import type * as http from "node:http"
import { createGunzip, createInflate } from "node:zlib"
import { format } from "node:util"
import { spawn } from "node:child_process"
import { PassThrough, Transform, type Duplex } from "node:stream"

import { HttpDuplex } from "./http-duplex.js"
import type { ServiceString } from "./types.js"
import { packSideband } from "./util.js"

const uploadPackHeader = "^\\S+ ([0-9a-fA-F]+)"

const decoder: Record<string, () => Duplex> = {
    gzip: () => createGunzip(),
    deflate: () => createInflate(),
}

export interface ServiceOptions {
    repo: string
    cwd: string
    service: ServiceString
}

/** One ref a `git push` asks to move. */
export interface RefUpdate {
    /** Full ref name, e.g. `refs/heads/main` or `refs/tags/v1`. */
    ref: string
    /** Sha before the push; all zeros when the push creates the ref. */
    last: string
    /** Sha after the push; all zeros when the push deletes the ref. */
    commit: string
}

/**
 * Splits `buf` into pkt-line payloads up to the first flush-pkt. Returns undefined while that flush has not
 * arrived yet; a malformed length ends the list early, leaving git to reject the request.
 */
function pktLines(buf: Buffer): Buffer[] | undefined {
    const lines: Buffer[] = []
    for (let i = 0; i + 4 <= buf.length;) {
        const len = parseInt(buf.toString("latin1", i, i + 4), 16)
        if (len === 0 || !(len >= 4)) return lines
        if (i + len > buf.length) return undefined
        lines.push(buf.subarray(i + 4, i + len))
        i += len
    }
    return undefined
}

/**
 * The ref updates of a receive-pack request's command list (`<old> <new> <ref>`, the first one followed by
 * `\0<capabilities>`), or undefined until the whole list has arrived.
 */
function parseCommands(buf: Buffer): RefUpdate[] | undefined {
    return pktLines(buf)?.flatMap((line) => {
        const m = /^([0-9a-f]+) ([0-9a-f]+) (refs\/[^\0\n]+)/.exec(line.toString("utf8"))
        return m ? [{ ref: m[3], last: m[1], commit: m[2] }] : []
    })
}

/**
 * The refs git-receive-pack's report-status says it updated (`ok <ref>` lines), read from its whole output,
 * with or without side-band. Empty when the client asked for no report.
 */
function reportedRefs(out: Buffer): Set<string> {
    // Under side-band every payload starts with its band (1 = the report, itself pkt-lines; 2/3 = progress and
    // errors, which may come first); a plain report starts with "unpack".
    const outer = pktLines(out) ?? []
    const sideband = outer.length > 0 && outer[0][0] <= 3
    const report = sideband
        ? (pktLines(Buffer.concat(outer.filter((l) => l[0] === 1).map((l) => l.subarray(1)))) ?? [])
        : outer
    // Everything after "ok " but the final LF: a ref name may hold Unicode whitespace, which `\S` would cut at.
    const lines = report.map((l) => l.toString("utf8").replace(/\n$/, ""))
    return new Set(lines.filter((l) => l.startsWith("ok ")).map((l) => l.slice(3)))
}

export class Service extends HttpDuplex {
    status: string
    override repo: string
    service: string
    override cwd: string
    logs: string[]
    last: string | undefined
    commit: string | undefined
    branch: string | undefined
    version: string | undefined
    /** The ref update the current `push`/`tag` event is about (the request's latest parsed one). */
    update: RefUpdate | undefined
    /** Every ref update in the request, in order — `update`/`last`/`commit` only hold the latest one. */
    updates: RefUpdate[]
    /** The `updates` git reports it applied, set when git-receive-pack exits (a declined ref is left out). */
    applied: RefUpdate[]
    evName: string | undefined
    username: string | undefined

    /**
     * Handles invoking the git-*-pack binaries.
     * @param opts - options to bootstrap the service object
     * @param req - http request object
     * @param res - http response
     */
    constructor(opts: ServiceOptions, req: http.IncomingMessage, res: http.ServerResponse) {
        super(req, res)

        this.status = "pending"
        this.repo = opts.repo
        this.service = opts.service
        this.cwd = opts.cwd
        this.logs = []
        this.updates = []
        this.applied = []

        // buffers the request body until the service is accepted, then replays it to git
        const buffered = new PassThrough()
        buffered.pause()

        // peeks at the decoded stream so we can parse the pkt-line header before accepting
        const ts = new PassThrough()

        const encoding = req.headers["content-encoding"]

        if (encoding && decoder[encoding]) {
            // data is compressed with gzip or deflate
            req.pipe(decoder[encoding]()).pipe(ts)
        } else {
            // data is not compressed
            req.pipe(ts)
        }

        const authorization = req.headers["authorization"]
        if (authorization) {
            const [scheme, token] = authorization.split(" ")
            if (scheme === "Basic" && token) {
                const [username] = Buffer.from(token, "base64").toString("utf8").split(":")
                this.username = username
            }
        }

        if (this.service === "receive-pack") {
            // The command list may span several chunks, so read up to its closing flush-pkt before parsing, and
            // only then pipe into the paused `buffered`: piped earlier, a list larger than the streams' buffers
            // stalls under backpressure before its flush arrives, and the push is never accepted.
            let head = Buffer.alloc(0)
            const onData = (chunk: Buffer) => {
                head = Buffer.concat([head, chunk])
                const updates = parseCommands(head)
                if (!updates) return
                ts.pause()
                ts.off("data", onData)
                buffered.write(head)
                ts.pipe(buffered)
                this.updates = updates
                for (const update of updates) {
                    this.update = update
                    this.last = update.last
                    this.commit = update.commit
                    if (update.ref.startsWith("refs/tags/")) {
                        this.version = update.ref.slice("refs/tags/".length)
                        this.evName = "tag"
                    } else {
                        // Any other ref (`refs/notes/*`, `refs/for/*`) is a push too, so a listener can refuse it.
                        this.branch = update.ref.replace(/^refs\/heads\//, "")
                        this.evName = "push"
                    }
                    this.emit("header", update)
                }
                // An empty list moves no ref, so there is nothing for a listener to allow or refuse.
                if (updates.length === 0) this.accept()
            }
            ts.on("data", onData)
        } else {
            ts.pipe(buffered)
            ts.once("data", (chunk: Buffer | string) => {
                const m = String(chunk).match(new RegExp(uploadPackHeader))
                if (!m) return
                this.commit = m[1]
                this.evName = "fetch"
                this.emit("header", { commit: this.commit })
            })
        }

        this.once("accept", () => {
            process.nextTick(() => {
                const cmd =
                    process.platform === "win32"
                        ? ["git", opts.service, "--stateless-rpc", opts.cwd]
                        : ["git-" + opts.service, "--stateless-rpc", opts.cwd]

                const ps = spawn(cmd[0], cmd.slice(1))

                ps.on("error", (error: Error) => {
                    this.emit("error", new Error(`${error.message} running command ${cmd.join(" ")}`))
                })

                this.emit("service", ps)

                const respStream = new Transform({
                    transform: (chunk: Buffer, _encoding, callback) => {
                        if (this.listenerCount("response") === 0) {
                            while (this.logs.length > 0) {
                                respStream.push(this.logs.pop())
                            }
                            respStream.push(chunk)
                            return callback()
                        }
                        // prevent git from sending the close signal
                        if (chunk.length === 4 && chunk.toString() === "0000") {
                            return callback()
                        }
                        respStream.push(chunk)
                        callback()
                    },
                    // Runs once every chunk of git's output has passed through `transform`, so the trailing log
                    // messages can neither be pushed after EOF nor cut off output still buffered under backpressure.
                    flush: (callback) => {
                        if (this.logs.length > 0) {
                            while (this.logs.length > 0) {
                                respStream.push(this.logs.pop())
                            }
                            respStream.push(Buffer.from("0000"))
                        }
                        callback()
                    },
                })

                ;(respStream as unknown as { log: Service["log"] }).log = this.log.bind(this)

                this.emit("response", respStream)

                ps.stdout.pipe(respStream).pipe(res)

                buffered.pipe(ps.stdin)
                buffered.resume()

                // git-receive-pack's output is just its report (and progress), so keep it to read the report.
                const out: Buffer[] = []
                if (this.service === "receive-pack") ps.stdout.on("data", (chunk: Buffer) => out.push(chunk))

                ps.on("close", (code: number | null) => {
                    const ok = reportedRefs(Buffer.concat(out))
                    this.applied = this.updates.filter((u) => ok.has(u.ref))
                    this.emit("exit", code)
                })
            })
        })

        this.once("reject", (code: number, msg: string) => {
            res.statusCode = code
            res.end(msg)
        })
    }

    log(...args: unknown[]): void {
        const line = format(...args)
        const SIDEBAND = String.fromCharCode(2) // PROGRESS
        const message = `${SIDEBAND}${line}\n`
        const formattedMessage = Buffer.from(packSideband(message))

        this.logs.unshift(formattedMessage.toString())
    }

    /**
     * Rejects the request in flight.
     * @param code - http response code
     * @param msg - message that should be displayed on the client
     */
    override reject(code: number, msg: string): void {
        if (this.status !== "pending") return

        if (msg === undefined && typeof code === "string") {
            msg = code
            code = 500
        }
        this.status = "rejected"
        this.emit("reject", code || 500, msg)
    }

    /**
     * Accepts the request to access the resource.
     */
    override accept(): void {
        if (this.status !== "pending") return

        this.status = "accepted"
        this.emit("accept")
    }
}
