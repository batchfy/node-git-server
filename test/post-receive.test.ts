import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { execFile, execFileSync } from "node:child_process"
import { Readable, Writable } from "node:stream"
import { promisify } from "node:util"
import type { AddressInfo } from "node:net"

import { Git, type GitOptions, type ReceiveData } from "../src/git.js"

const execFileAsync = promisify(execFile)
const ZERO = "0000000000000000000000000000000000000000"

/** Runs git in `cwd`, returning trimmed stdout; rejects on a non-zero exit. */
async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, { cwd })
    return stdout.trim()
}

/** Runs git in `cwd` and resolves with its exit code instead of rejecting. */
async function gitCode(cwd: string, ...args: string[]): Promise<number> {
    try {
        await execFileAsync("git", args, { cwd })
        return 0
    } catch (error) {
        return (error as { code: number }).code
    }
}

/** A promise plus its resolver, for waiting on a callback without sleeping. */
function deferred<T = void>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => (resolve = r))
    return { promise, resolve }
}

interface Fixture {
    repos: Git
    url: string
    bareDir: string
    srcDir: string
    calls: ReceiveData[]
    /** Records a call and wakes `nextCall` — what the default `postReceive` does; custom ones call it too. */
    record: (data: ReceiveData) => void
    /** Resolves with the next `postReceive` call (or the one already recorded at that index). */
    nextCall: () => Promise<ReceiveData>
    commit: (file: string, content: string) => Promise<string>
    close: () => Promise<void>
}

/**
 * A server with one bare repo "doom" and a local clone source dir. `postReceive` defaults to
 * recording each call; pass `options` to override it.
 */
async function setup(options: GitOptions = {}): Promise<Fixture> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ngs-post-receive-"))
    const repoDir = path.join(root, "repos")
    const srcDir = path.join(root, "src")
    fs.mkdirSync(repoDir)
    fs.mkdirSync(srcDir)

    const calls: ReceiveData[] = []
    const waiters: Array<{ index: number; resolve: (d: ReceiveData) => void }> = []
    const record = (data: ReceiveData) => {
        calls.push(data)
        for (const w of waiters.filter((w) => w.index < calls.length)) w.resolve(calls[w.index])
    }
    let consumed = 0
    const nextCall = () => {
        const index = consumed++
        if (index < calls.length) return Promise.resolve(calls[index])
        return new Promise<ReceiveData>((resolve) => waiters.push({ index, resolve }))
    }

    const repos = new Git(repoDir, { postReceive: record, ...options })
    await new Promise<void>((resolve, reject) => repos.create("doom", (err) => (err ? reject(err) : resolve())))

    const server = http.createServer((req, res) => repos.handle(req, res))
    await new Promise<void>((resolve) => server.listen(0, resolve))
    const url = `http://localhost:${(server.address() as AddressInfo).port}/doom`

    await git(srcDir, "init")
    const commit = async (file: string, content: string) => {
        fs.writeFileSync(path.join(srcDir, file), content)
        await git(srcDir, "add", file)
        await git(srcDir, "commit", "-m", `write ${file}`)
        return git(srcDir, "rev-parse", "HEAD")
    }

    return {
        repos,
        url,
        bareDir: path.join(repoDir, "doom.git"),
        srcDir,
        calls,
        record,
        nextCall,
        commit,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }
}

describe("postReceive", () => {
    let fx: Fixture | undefined

    afterEach(async () => {
        await fx?.close()
        fx = undefined
    })

    test("a first push to a branch: called once with the created ref, after the bare repo already has it", async () => {
        let refAtCallTime: string | undefined
        const f = (fx = await setup({
            postReceive: async (data) => {
                refAtCallTime = await git(f.bareDir, "rev-parse", "refs/heads/main")
                f.record(data)
            },
        }))
        const sha = await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        await vi.waitFor(() => expect(f.calls).toHaveLength(1))

        expect(f.calls[0]).toEqual({ repo: "doom", updates: [{ ref: "refs/heads/main", last: ZERO, commit: sha }] })
        expect(refAtCallTime).toBe(sha)
    })

    test("a fast-forward push reports the previous sha as `last`", async () => {
        const f = (fx = await setup())
        const first = await f.commit("a.txt", "a")
        await git(f.srcDir, "push", f.url, "main")
        await f.nextCall()

        const second = await f.commit("b.txt", "b")
        await git(f.srcDir, "push", f.url, "main")

        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/main", last: first, commit: second }],
        })
        expect(f.calls).toHaveLength(2)
    })

    test("pushing two branches in one request calls it once, with both updates", async () => {
        const f = (fx = await setup())
        const mainSha = await f.commit("a.txt", "a")
        await git(f.srcDir, "checkout", "-b", "dev")
        const devSha = await f.commit("b.txt", "b")

        await git(f.srcDir, "push", f.url, "main", "dev")
        const call = await f.nextCall()

        expect(call.repo).toBe("doom")
        expect([...call.updates].sort((a, b) => a.ref.localeCompare(b.ref))).toEqual([
            { ref: "refs/heads/dev", last: ZERO, commit: devSha },
            { ref: "refs/heads/main", last: ZERO, commit: mainSha },
        ])
        expect(f.calls).toHaveLength(1)
    })

    test("a tag push is reported under refs/tags", async () => {
        const f = (fx = await setup())
        const sha = await f.commit("a.txt", "a")
        await git(f.srcDir, "push", f.url, "main")
        await f.nextCall()

        await git(f.srcDir, "tag", "v1")
        await git(f.srcDir, "push", f.url, "v1")

        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/tags/v1", last: ZERO, commit: sha }],
        })
    })

    test("deleting a branch is reported with an all-zero `commit`", async () => {
        const f = (fx = await setup())
        await f.commit("a.txt", "a")
        await git(f.srcDir, "checkout", "-b", "dev")
        const devSha = await f.commit("b.txt", "b")
        await git(f.srcDir, "push", f.url, "main", "dev")
        await f.nextCall()

        await git(f.srcDir, "push", f.url, ":dev")

        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/dev", last: devSha, commit: ZERO }],
        })
        expect(await gitCode(f.bareDir, "rev-parse", "--verify", "refs/heads/dev")).not.toBe(0)
    })

    test("a push the `push` listener rejects never reaches it", async () => {
        const f = (fx = await setup())
        let rejectNext = true
        f.repos.on("push", (push) => {
            if (rejectNext) push.reject(403, "denied")
            else push.accept()
        })
        await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).not.toBe(0)

        // The next accepted push creates main (last = zeros), which proves the rejected one moved nothing,
        // and it must be the first and only call.
        rejectNext = false
        const sha = await f.commit("b.txt", "b")
        await git(f.srcDir, "push", f.url, "main")
        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/main", last: ZERO, commit: sha }],
        })
        expect(f.calls).toHaveLength(1)
    })

    test("a ref git declines (denyNonFastForwards) is left out; if nothing moved, it is not called", async () => {
        const f = (fx = await setup())
        await f.commit("a.txt", "a")
        await git(f.srcDir, "push", f.url, "main")
        await f.nextCall()
        await git(f.bareDir, "config", "receive.denyNonFastForwards", "true")

        // Rewrite main, then force-push it alongside a brand-new branch: git declines main, accepts dev.
        await git(f.srcDir, "commit", "--amend", "-m", "rewritten")
        await git(f.srcDir, "branch", "dev")
        const devSha = await git(f.srcDir, "rev-parse", "dev")
        expect(await gitCode(f.srcDir, "push", "--force", f.url, "main", "dev")).not.toBe(0)
        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/dev", last: ZERO, commit: devSha }],
        })

        // A force-push of main alone moves nothing at all — the next call must be the later, real push.
        expect(await gitCode(f.srcDir, "push", "--force", f.url, "main")).not.toBe(0)
        await git(f.srcDir, "checkout", "-b", "feature")
        const featureSha = await f.commit("c.txt", "c")
        await git(f.srcDir, "push", f.url, "feature")
        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/feature", last: ZERO, commit: featureSha }],
        })
        // first push of main, then dev, then feature — the declined main-only push added nothing
        expect(f.calls).toHaveLength(3)
    })

    test("a slow callback does not hold up the client's git push", async () => {
        const started = deferred()
        const release = deferred()
        let finished = false
        const f = (fx = await setup({
            postReceive: async () => {
                started.resolve()
                await release.promise
                finished = true
            },
        }))
        await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        await started.promise
        expect(finished).toBe(false)

        release.resolve()
        await vi.waitFor(() => expect(finished).toBe(true))
    })

    test("a rejecting callback only logs a warning; the push lands and the next push still calls it", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const boom = new Error("post-push work failed")
        let attempts = 0
        const f = (fx = await setup({
            postReceive: async (data) => {
                attempts++
                if (attempts === 1) throw boom
                f.record(data)
            },
        }))
        const first = await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
        expect(warn.mock.calls[0][0]).toContain("doom")
        expect(warn.mock.calls[0][1]).toBe(boom)
        expect(await git(f.bareDir, "rev-parse", "refs/heads/main")).toBe(first)

        const second = await f.commit("b.txt", "b")
        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        expect(await f.nextCall()).toEqual({
            repo: "doom",
            updates: [{ ref: "refs/heads/main", last: first, commit: second }],
        })
        expect(warn).toHaveBeenCalledTimes(1)
        warn.mockRestore()
    })

    test("a synchronously throwing callback only logs a warning, and the server keeps serving", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const boom = new Error("sync failure")
        const f = (fx = await setup({
            postReceive: () => {
                throw boom
            },
        }))
        const sha = await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
        expect(warn.mock.calls[0][1]).toBe(boom)

        // The same server still answers a clone with the pushed commit.
        const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "ngs-clone-"))
        await git(cloneDir, "clone", f.url, "copy")
        expect(await git(path.join(cloneDir, "copy"), "rev-parse", "HEAD")).toBe(sha)
        warn.mockRestore()
    })

    test("a failing callback with no `error` listener does not crash the process", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const f = (fx = await setup({ postReceive: () => Promise.reject(new Error("nobody listens")) }))
        expect(f.repos.listenerCount("error")).toBe(0)
        await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
        warn.mockRestore()
    })

    test("fetches and clones never call it", async () => {
        const f = (fx = await setup())
        await f.commit("a.txt", "a")
        await git(f.srcDir, "push", f.url, "main")
        await f.nextCall()

        const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "ngs-clone-"))
        await git(cloneDir, "clone", f.url, "copy")
        await git(path.join(cloneDir, "copy"), "fetch", "origin")

        // A later push is the next call — nothing was recorded for the clone or the fetch in between.
        const sha = await f.commit("b.txt", "b")
        await git(f.srcDir, "push", f.url, "main")
        expect((await f.nextCall()).updates[0].commit).toBe(sha)
        expect(f.calls).toHaveLength(2)
    })

    test("concurrent pushes to different branches each get their own call", async () => {
        const f = (fx = await setup())
        await f.commit("a.txt", "a")
        await git(f.srcDir, "push", f.url, "main")
        await f.nextCall()

        const shas: Record<string, string> = {}
        for (const branch of ["b1", "b2", "b3"]) {
            await git(f.srcDir, "checkout", "-b", branch, "main")
            shas[branch] = await f.commit(`${branch}.txt`, branch)
        }
        await Promise.all(["b1", "b2", "b3"].map((b) => git(f.srcDir, "push", f.url, b)))

        await vi.waitFor(() => expect(f.calls).toHaveLength(4))
        const seen = f.calls.slice(1).flatMap((c) => c.updates.map((u) => [u.ref, u.commit]))
        expect(Object.fromEntries(seen)).toEqual({
            "refs/heads/b1": shas.b1,
            "refs/heads/b2": shas.b2,
            "refs/heads/b3": shas.b3,
        })
    })

    test("without postReceive, pushes behave exactly as before", async () => {
        const f = (fx = await setup({ postReceive: undefined }))
        const sha = await f.commit("a.txt", "a")

        expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
        expect(await git(f.bareDir, "rev-parse", "refs/heads/main")).toBe(sha)
        expect(f.calls).toHaveLength(0)
    })

    describe("fires per ref movement, not per commit", () => {
        test("one push carrying five commits on one branch: exactly one call, with only the before/after tips", async () => {
            const f = (fx = await setup())
            const base = await f.commit("base.txt", "base")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()

            const shas: string[] = []
            for (let i = 1; i <= 5; i++) shas.push(await f.commit(`c${i}.txt`, `commit ${i}`))
            await git(f.srcDir, "push", f.url, "main")

            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/main", last: base, commit: shas[4] }],
            })
            // The four intermediate commits are not reported anywhere.
            for (const sha of shas.slice(0, 4)) {
                expect(f.calls.flatMap((c) => c.updates).some((u) => u.commit === sha || u.last === sha)).toBe(false)
            }
            // A later push is the very next call — nothing else was queued for the five commits.
            const after = await f.commit("after.txt", "after")
            await git(f.srcDir, "push", f.url, "main")
            expect((await f.nextCall()).updates).toEqual([{ ref: "refs/heads/main", last: shas[4], commit: after }])
            expect(f.calls).toHaveLength(3)
        })

        test("a first push carrying a deep history (25 commits) is still one call", async () => {
            const f = (fx = await setup())
            let tip = ""
            for (let i = 1; i <= 25; i++) tip = await f.commit(`deep${i}.txt`, `deep ${i}`)
            await git(f.srcDir, "push", f.url, "main")

            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/main", last: ZERO, commit: tip }],
            })
            const count = await git(f.bareDir, "rev-list", "--count", "refs/heads/main")
            expect(count).toBe("25")
            expect(f.calls).toHaveLength(1)
        })

        test("three pushes of one commit each: three calls, each chaining from the previous tip", async () => {
            const f = (fx = await setup())
            let last = ZERO
            for (let i = 1; i <= 3; i++) {
                const sha = await f.commit(`p${i}.txt`, `push ${i}`)
                await git(f.srcDir, "push", f.url, "main")
                expect(await f.nextCall()).toEqual({
                    repo: "doom",
                    updates: [{ ref: "refs/heads/main", last, commit: sha }],
                })
                last = sha
            }
            expect(f.calls).toHaveLength(3)
        })

        test("pushing an existing commit to a new branch (no new commits) still moves a ref: one call", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()
            const objectsBefore = await git(f.bareDir, "count-objects", "-v")

            await git(f.srcDir, "push", f.url, "main:refs/heads/alias")

            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/alias", last: ZERO, commit: sha }],
            })
            // No commit travelled: the object store is exactly what it was.
            expect(await git(f.bareDir, "count-objects", "-v")).toBe(objectsBefore)
            expect(f.calls).toHaveLength(2)
        })

        test("a push where git declines every ref moves nothing: no call at all", async () => {
            const f = (fx = await setup())
            const original = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()
            await git(f.bareDir, "config", "receive.denyNonFastForwards", "true")

            // Three rewritten commits in one force-push, all declined.
            await git(f.srcDir, "commit", "--amend", "-m", "rewritten 1")
            await f.commit("b.txt", "b")
            await f.commit("c.txt", "c")
            expect(await gitCode(f.srcDir, "push", "--force", f.url, "main")).not.toBe(0)
            expect(await git(f.bareDir, "rev-parse", "refs/heads/main")).toBe(original)

            // The declined push produced no call: the next call is this later push to a fresh branch.
            await git(f.srcDir, "checkout", "-b", "fresh")
            const fresh = await f.commit("d.txt", "d")
            await git(f.srcDir, "push", f.url, "fresh")
            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/fresh", last: ZERO, commit: fresh }],
            })
            expect(f.calls).toHaveLength(2)
        })
    })

    describe("reads every ref of the command list, and only what git reports it applied", () => {
        /** Encodes one pkt-line. */
        const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line

        /**
         * POSTs `chunks` to `git-receive-pack` through `repos.handle`, each one a separate `data` event as a
         * slow network delivers it, and resolves with the response body.
         */
        function postReceivePack(repos: Git, chunks: Buffer[]): Promise<string> {
            const req = Object.assign(Readable.from(chunks), {
                method: "POST",
                url: "/doom/git-receive-pack",
                headers: {},
            })
            const out: Buffer[] = []
            const res = Object.assign(
                new Writable({
                    write(chunk: Buffer, _encoding, callback) {
                        out.push(chunk)
                        callback()
                    },
                }),
                { statusCode: 200, setHeader: () => undefined }
            )
            return new Promise((resolve) => {
                res.on("finish", () => resolve(Buffer.concat(out).toString("latin1")))
                repos.handle(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse)
            })
        }

        /** A receive-pack request creating each of `refs` at `sha`: the command list, its flush, then the pack. */
        function createRequest(srcDir: string, sha: string, refs: string[], caps: string): Buffer {
            const commands = refs.map((ref, i) => pkt(`${ZERO} ${sha} ${ref}${i === 0 ? `\0${caps}` : ""}\n`))
            const pack = execFileSync("git", ["pack-objects", "--stdout", "--revs"], { cwd: srcDir, input: `${sha}\n` })
            return Buffer.concat([Buffer.from(commands.join("") + "0000", "latin1"), pack])
        }

        test("ref names containing `00` reach the events and postReceive whole", async () => {
            const f = (fx = await setup())
            const seen: string[] = []
            f.repos.on("push", (push) => {
                seen.push(`push ${push.branch} ${push.update.ref}`)
                push.accept()
            })
            f.repos.on("tag", (tag) => {
                seen.push(`tag ${tag.version} ${tag.update.ref}`)
                tag.accept()
            })
            const sha = await f.commit("a.txt", "a")
            await git(f.srcDir, "branch", "fix-1001")
            await git(f.srcDir, "tag", "v2.00")

            expect(await gitCode(f.srcDir, "push", f.url, "fix-1001", "v2.00")).toBe(0)
            await vi.waitFor(() => expect(f.calls).toHaveLength(1))

            expect(seen.sort()).toEqual(["push fix-1001 refs/heads/fix-1001", "tag v2.00 refs/tags/v2.00"])
            expect(f.calls[0].updates).toEqual([
                { ref: "refs/heads/fix-1001", last: ZERO, commit: sha },
                { ref: "refs/tags/v2.00", last: ZERO, commit: sha },
            ])
        })

        test("a command list split across request chunks: every ref is reported, not only the first chunk's", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")
            const body = createRequest(f.srcDir, sha, ["refs/heads/a", "refs/heads/b"], "report-status")
            // Split inside the second command's pkt-line, so the first chunk holds one whole command.
            const cut = body.indexOf("refs/heads/b")

            const response = await postReceivePack(f.repos, [body.subarray(0, cut), body.subarray(cut)])
            await vi.waitFor(() => expect(f.calls).toHaveLength(1))

            expect(response).toContain("ok refs/heads/a")
            expect(response).toContain("ok refs/heads/b")
            expect(f.calls[0].updates).toEqual([
                { ref: "refs/heads/a", last: ZERO, commit: sha },
                { ref: "refs/heads/b", last: ZERO, commit: sha },
            ])
        })

        test("a client that asks for no report-status: the ref lands, but postReceive is not called for it", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")

            const response = await postReceivePack(f.repos, [createRequest(f.srcDir, sha, ["refs/heads/quiet"], "")])
            expect(response).not.toContain("ok refs/heads/quiet")
            expect(await git(f.bareDir, "rev-parse", "refs/heads/quiet")).toBe(sha)

            // The next real push is the first call: nothing was recorded for the unreported one.
            await git(f.srcDir, "push", f.url, "main")
            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/main", last: ZERO, commit: sha }],
            })
            expect(f.calls).toHaveLength(1)
        })

        test("a command list of 1000 refs in 8 KiB chunks (~100 KB, under the stream buffers) is parsed and pushed whole", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")
            const refs = Array.from({ length: 1000 }, (_, i) => `refs/heads/b${i}`)
            const body = createRequest(f.srcDir, sha, refs, "report-status")
            const chunks: Buffer[] = []
            for (let i = 0; i < body.length; i += 8192) chunks.push(body.subarray(i, i + 8192))

            const response = postReceivePack(f.repos, chunks)
            await vi.waitFor(() => expect(f.calls).toHaveLength(1), { timeout: 5000 })

            expect(f.calls[0].updates).toEqual(refs.map((ref) => ({ ref, last: ZERO, commit: sha })))
            expect(await response).toContain("ok refs/heads/b999")
            expect(await git(f.bareDir, "rev-parse", "refs/heads/b999")).toBe(sha)
        })

        test("a command list that never ends is not read past the stream buffers (no unbounded memory or CPU)", async () => {
            const f = (fx = await setup())
            const line = Buffer.from(pkt(`${ZERO} ${"1".repeat(40)} refs/heads/x\n`).repeat(100))
            let sent = 0
            // 4 MB of commands with no flush-pkt, generated only as fast as the server reads them.
            const req = Object.assign(
                new Readable({
                    read() {
                        sent += line.length
                        this.push(sent <= 4 << 20 ? line : null)
                    },
                }),
                { method: "POST", url: "/doom/git-receive-pack", headers: {} }
            )
            const res = Object.assign(new Writable({ write: (_c, _e, callback) => callback() }), {
                statusCode: 200,
                setHeader: () => undefined,
            })
            f.repos.handle(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse)

            // Backpressure reaches the request: its own buffer fills, and the server stops pulling.
            await vi.waitFor(() => expect(req.readableLength).toBeGreaterThanOrEqual(req.readableHighWaterMark), {
                timeout: 2000,
            })
            expect(sent).toBeLessThan(512 * 1024)
            expect(f.calls).toHaveLength(0)
            req.destroy()
        })

        test("ref names with Unicode whitespace (U+00A0, U+3000) are reported whole", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")
            await git(f.srcDir, "branch", "release\u00a0candidate")
            await git(f.srcDir, "tag", "v\u30001")

            expect(await gitCode(f.srcDir, "push", f.url, "release\u00a0candidate", "v\u30001")).toBe(0)
            await vi.waitFor(() => expect(f.calls).toHaveLength(1))

            expect(f.calls[0].updates).toEqual([
                { ref: "refs/heads/release\u00a0candidate", last: ZERO, commit: sha },
                { ref: "refs/tags/v\u30001", last: ZERO, commit: sha },
            ])
        })

        test("a ref outside heads and tags is a `push` event with its real update, never a fake `tag`", async () => {
            const f = (fx = await setup())
            const seen: unknown[] = []
            f.repos.on("tag", (tag) => {
                seen.push(["tag", tag.update.ref])
                tag.accept()
            })
            f.repos.on("push", (push) => {
                seen.push(["push", push.branch, { ...push.update }])
                push.accept()
            })
            await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()
            seen.length = 0
            await git(f.srcDir, "notes", "add", "-m", "a note")
            const notes = await git(f.srcDir, "rev-parse", "refs/notes/commits")

            expect(await gitCode(f.srcDir, "push", f.url, "refs/notes/commits")).toBe(0)

            const update = { ref: "refs/notes/commits", last: ZERO, commit: notes }
            expect(await f.nextCall()).toEqual({ repo: "doom", updates: [update] })
            expect(seen).toEqual([["push", "refs/notes/commits", update]])
        })

        test("a `push` listener can still refuse a ref outside heads and tags", async () => {
            const f = (fx = await setup())
            f.repos.on("push", (push) => {
                if (push.update.ref.startsWith("refs/heads/")) push.accept()
                else push.reject(403, "only branches")
            })
            await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()
            await git(f.srcDir, "notes", "add", "-m", "a note")

            expect(await gitCode(f.srcDir, "push", f.url, "refs/notes/commits")).not.toBe(0)
            expect(await gitCode(f.bareDir, "rev-parse", "--verify", "refs/notes/commits")).not.toBe(0)
            expect(f.calls).toHaveLength(1)
        })

        test("an empty command list emits no event and moves nothing", async () => {
            const f = (fx = await setup())
            const events: string[] = []
            f.repos.on("tag", (tag) => {
                events.push("tag")
                tag.accept()
            })
            f.repos.on("push", (push) => {
                events.push("push")
                push.accept()
            })

            await postReceivePack(f.repos, [Buffer.from("0000")])

            expect(events).toEqual([])
            expect(await git(f.bareDir, "for-each-ref")).toBe("")
            expect(f.calls).toHaveLength(0)
        })

        test("a ref another push moves again before the callback runs is still reported for this push", async () => {
            const f = (fx = await setup())
            const first = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()

            // Stands in for a second push landing right after this one: the hook runs before git-receive-pack
            // exits, and moves main back, so a read-back of the refs at exit sees the other push's sha.
            const hook = path.join(f.bareDir, "hooks", "post-receive")
            fs.writeFileSync(hook, `#!/bin/sh\nexec git update-ref refs/heads/main ${first}\n`, { mode: 0o755 })
            const second = await f.commit("b.txt", "b")
            expect(await gitCode(f.srcDir, "push", f.url, "main")).toBe(0)
            await vi.waitFor(() => expect(f.calls).toHaveLength(2))

            expect(f.calls[1]).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/main", last: first, commit: second }],
            })
            expect(await git(f.bareDir, "rev-parse", "refs/heads/main")).toBe(first)
        })
    })

    describe("push/tag events carry the same RefUpdate", () => {
        test("a first push: the push event's update is the created ref, and matches what postReceive gets", async () => {
            const f = (fx = await setup())
            const seen: Array<{ branch: string; commit: string; update: unknown }> = []
            f.repos.on("push", (push) => {
                seen.push({ branch: push.branch, commit: push.commit, update: { ...push.update } })
                push.accept()
            })
            const sha = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")

            const call = await f.nextCall()
            expect(seen).toEqual([
                { branch: "main", commit: sha, update: { ref: "refs/heads/main", last: ZERO, commit: sha } },
            ])
            expect(call.updates).toEqual([seen[0].update])
        })

        test("a fast-forward: update.last is the previous tip, without the pkt-line length prefix", async () => {
            const f = (fx = await setup())
            const first = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()

            const updates: unknown[] = []
            f.repos.on("push", (push) => {
                updates.push({ ...push.update })
                push.accept()
            })
            const second = await f.commit("b.txt", "b")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()

            expect(updates).toEqual([{ ref: "refs/heads/main", last: first, commit: second }])
        })

        test("a two-branch push: each push event sees its own ref's update, in request order", async () => {
            const f = (fx = await setup())
            const mainSha = await f.commit("a.txt", "a")
            await git(f.srcDir, "checkout", "-b", "dev")
            const devSha = await f.commit("b.txt", "b")

            const seen: Array<{ branch: string; update: unknown }> = []
            f.repos.on("push", (push) => {
                seen.push({ branch: push.branch, update: { ...push.update } })
                push.accept()
            })
            await git(f.srcDir, "push", f.url, "main", "dev")
            const call = await f.nextCall()

            const byBranch = Object.fromEntries(seen.map((e) => [e.branch, e.update]))
            expect(byBranch).toEqual({
                main: { ref: "refs/heads/main", last: ZERO, commit: mainSha },
                dev: { ref: "refs/heads/dev", last: ZERO, commit: devSha },
            })
            // The events saw the updates in the same order postReceive lists them.
            expect(seen.map((e) => e.update)).toEqual(call.updates)
        })

        test("a tag push: the tag event's update is under refs/tags, with version set as before", async () => {
            const f = (fx = await setup())
            const sha = await f.commit("a.txt", "a")
            await git(f.srcDir, "push", f.url, "main")
            await f.nextCall()

            const seen: Array<{ version: string; update: unknown }> = []
            f.repos.on("tag", (tag) => {
                seen.push({ version: tag.version, update: { ...tag.update } })
                tag.accept()
            })
            await git(f.srcDir, "tag", "v1")
            await git(f.srcDir, "push", f.url, "v1")
            await f.nextCall()

            expect(seen).toEqual([{ version: "v1", update: { ref: "refs/tags/v1", last: ZERO, commit: sha } }])
        })

        test("a rejected push still exposed its update to the listener, and postReceive never runs", async () => {
            const f = (fx = await setup())
            const seen: unknown[] = []
            let reject = true
            f.repos.on("push", (push) => {
                seen.push({ ...push.update })
                if (reject) push.reject(403, "denied")
                else push.accept()
            })
            const sha = await f.commit("a.txt", "a")

            expect(await gitCode(f.srcDir, "push", f.url, "main")).not.toBe(0)
            expect(seen).toEqual([{ ref: "refs/heads/main", last: ZERO, commit: sha }])

            reject = false
            await git(f.srcDir, "push", f.url, "main")
            expect(await f.nextCall()).toEqual({
                repo: "doom",
                updates: [{ ref: "refs/heads/main", last: ZERO, commit: sha }],
            })
            expect(f.calls).toHaveLength(1)
        })
    })
})
