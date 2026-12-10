import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type http from "node:http"
import { execFile, spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"
import { promisify } from "node:util"

import { Service } from "../src/service.js"

const execFileAsync = promisify(execFile)

/** Runs git in `cwd`, returning trimmed stdout; rejects on a non-zero exit. */
async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, { cwd })
    return stdout.trim()
}

/** Encodes one pkt-line. */
const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line

/** Runs `git upload-pack --stateless-rpc` on `bareDir` directly, for the bytes the service must relay unchanged. */
function uploadPackDirect(bareDir: string, body: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const ps = spawn("git", ["upload-pack", "--stateless-rpc", bareDir])
        const chunks: Buffer[] = []
        ps.stdout.on("data", (c: Buffer) => chunks.push(c))
        ps.on("error", reject)
        ps.on("close", () => resolve(Buffer.concat(chunks)))
        ps.stdin.end(body)
    })
}

describe("a slow client", () => {
    let root: string
    let bareDir: string
    let body: string
    let expected: Buffer

    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "ngs-slow-client-"))
        bareDir = path.join(root, "big.git")
        const srcDir = path.join(root, "src")
        fs.mkdirSync(srcDir)
        await git(root, "init", "--bare", bareDir)
        await git(srcDir, "init")
        // Incompressible, so the pack is MBs and git finishes writing long before the slow client has read it.
        fs.writeFileSync(path.join(srcDir, "big.bin"), crypto.randomBytes(2 << 20))
        await git(srcDir, "add", "big.bin")
        await git(srcDir, "commit", "-m", "big")
        await git(srcDir, "push", bareDir, "main")
        const sha = await git(srcDir, "rev-parse", "HEAD")

        body = pkt(`want ${sha}\n`) + "0000" + pkt("done\n")
        expected = await uploadPackDirect(bareDir, body)
        expect(expected.length).toBeGreaterThan(2 << 20)
    })

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

    // Whether the tail is still queued when git exits depends on the reader's pace, so try several.
    test.each([
        { highWaterMark: 1, delayMs: 1 },
        { highWaterMark: 16384, delayMs: 1 },
        { highWaterMark: 16384, delayMs: 5 },
    ])(
        "gets the whole upload-pack response, never one cut off at git's exit (highWaterMark $highWaterMark, $delayMs ms per chunk)",
        async ({ highWaterMark, delayMs }) => {
            const req = Object.assign(Readable.from([Buffer.from(body)]), { headers: {} })
            const chunks: Buffer[] = []
            const res = new Writable({
                highWaterMark,
                write(chunk: Buffer, _encoding, callback) {
                    chunks.push(chunk)
                    // Models a slow network reader, so the response is under backpressure when git exits.
                    setTimeout(callback, delayMs)
                },
            })
            const finished = new Promise<void>((resolve, reject) => {
                res.on("finish", resolve)
                res.on("error", reject)
            })

            new Service(
                { repo: "big", cwd: bareDir, service: "upload-pack" },
                req as unknown as http.IncomingMessage,
                res as unknown as http.ServerResponse
            ).accept()
            await finished

            const received = Buffer.concat(chunks)
            expect(received.length).toBe(expected.length)
            expect(received.equals(expected)).toBe(true)
        },
        60_000
    )
})
