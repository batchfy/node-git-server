import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import type { AddressInfo } from "node:net"

import { Git, type GitAuthenticateOptions } from "../src/git.js"

const execFileAsync = promisify(execFile)
const ZERO = "0000000000000000000000000000000000000000"

/** Runs git in `cwd`, returning trimmed stdout; rejects on a non-zero exit. */
async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, { cwd })
    return stdout.trim()
}

/** Encodes one pkt-line. */
const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line

/**
 * The POST endpoints run git itself, so they must ask `authenticate` exactly like `info/refs` does: a client can
 * skip the `info/refs` request and POST straight to `git-receive-pack` / `git-upload-pack`.
 */
describe("authenticate guards every endpoint that reads or writes a repo, not only info/refs", () => {
    let root: string
    let repos: Git
    let base: string
    let bareDir: string
    let sha: string
    let pack: Buffer
    const asked: Array<{ type: string; repo: string }> = []
    const events: string[] = []

    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "ngs-auth-"))
        const srcDir = path.join(root, "src")
        fs.mkdirSync(srcDir)
        await git(srcDir, "init")
        fs.writeFileSync(path.join(srcDir, "a.txt"), "a")
        await git(srcDir, "add", "a.txt")
        await git(srcDir, "commit", "-m", "a")
        sha = await git(srcDir, "rev-parse", "HEAD")
        pack = execFileSync("git", ["pack-objects", "--stdout", "--revs"], { cwd: srcDir, input: `${sha}\n` })

        repos = new Git(path.join(root, "repos"), {
            // Only root:root may do anything.
            authenticate: async ({ type, repo, user }: GitAuthenticateOptions) => {
                asked.push({ type, repo })
                const [username, password] = await user()
                if (username !== "root" || password !== "root") return new Error("wrong credentials")
            },
            postReceive: () => void events.push("postReceive"),
        })
        repos.on("push", (push) => {
            events.push("push")
            push.accept()
        })
        repos.on("fetch", (fetch) => {
            events.push("fetch")
            fetch.accept()
        })
        await new Promise<void>((resolve, reject) => repos.create("doom", (err) => (err ? reject(err) : resolve())))
        bareDir = path.join(root, "repos", "doom.git")
        await git(srcDir, "push", bareDir, "main")

        await new Promise<void>((resolve) => repos.listen(0, { type: "http" }, resolve))
        base = `http://localhost:${(repos.server?.address() as AddressInfo).port}/doom`
    })

    afterAll(async () => {
        await repos.close()
        fs.rmSync(root, { recursive: true, force: true })
    })

    beforeEach(() => {
        asked.length = 0
        events.length = 0
    })

    /** A receive-pack request creating `ref` at `sha`. */
    const pushBody = (ref: string) =>
        Buffer.concat([Buffer.from(pkt(`${ZERO} ${sha} ${ref}\0report-status\n`) + "0000"), pack])

    const basic = (credentials: string) => ({ authorization: `Basic ${Buffer.from(credentials).toString("base64")}` })

    test.each([
        { who: "no credentials", headers: {} },
        { who: "a wrong password", headers: basic("root:wrong") },
    ])("a push POSTed straight to git-receive-pack with $who gets 401 and moves no ref", async ({ headers }) => {
        const res = await fetch(`${base}/git-receive-pack`, {
            method: "POST",
            headers,
            body: pushBody("refs/heads/evil"),
        })

        expect(res.status).toBe(401)
        expect(await res.text()).not.toContain("ok refs/heads/evil")
        await expect(git(bareDir, "rev-parse", "--verify", "refs/heads/evil")).rejects.toThrow()
        expect(events).toEqual([])
    })

    test("a fetch POSTed straight to git-upload-pack without credentials gets 401 and no pack", async () => {
        const body = pkt(`want ${sha}\n`) + "0000" + pkt("done\n")
        const res = await fetch(`${base}/git-upload-pack`, { method: "POST", body })

        expect(res.status).toBe(401)
        expect(await res.text()).not.toContain("PACK")
        expect(events).toEqual([])
    })

    test("GET /:repo/HEAD without credentials gets 401 and not the default branch; with them, HEAD is served", async () => {
        const anonymous = await fetch(`${base}.git/HEAD`)
        expect(anonymous.status).toBe(401)
        expect(await anonymous.text()).not.toContain("refs/heads")

        const signedIn = await fetch(`${base}.git/HEAD`, { headers: basic("root:root") })
        expect(signedIn.status).toBe(200)
        expect(await signedIn.text()).toBe("ref: refs/heads/main\n")
        expect(asked).toEqual([
            { type: "fetch", repo: "doom" },
            { type: "fetch", repo: "doom" },
        ])
    })

    test("with autoCreate, GET /:repo/HEAD without credentials gets 401 and creates no repo", async () => {
        const dir = path.join(root, "auto")
        const auto = new Git(dir, { autoCreate: true, authenticate: (_options, next) => next(new Error("no")) })
        await new Promise<void>((resolve) => auto.listen(0, { type: "http" }, resolve))
        try {
            const port = (auto.server?.address() as AddressInfo).port
            const res = await fetch(`http://localhost:${port}/newrepo/HEAD`)

            expect(res.status).toBe(401)
            expect(fs.existsSync(path.join(dir, "newrepo.git"))).toBe(false)
            expect(await auto.exists("newrepo")).toBe(false)
        } finally {
            await auto.close()
        }
    })

    test("with the right credentials the same POSTs are asked about as push/fetch on the repo, and go through", async () => {
        const push = await fetch(`${base}/git-receive-pack`, {
            method: "POST",
            headers: basic("root:root"),
            body: pushBody("refs/heads/allowed"),
        })
        expect(push.status).toBe(200)
        expect(await push.text()).toContain("ok refs/heads/allowed")
        expect(await git(bareDir, "rev-parse", "refs/heads/allowed")).toBe(sha)

        const fetchRes = await fetch(`${base}/git-upload-pack`, {
            method: "POST",
            headers: basic("root:root"),
            body: pkt(`want ${sha}\n`) + "0000" + pkt("done\n"),
        })
        expect(fetchRes.status).toBe(200)
        expect(await fetchRes.text()).toContain("PACK")

        expect(asked).toEqual([
            { type: "push", repo: "doom" },
            { type: "fetch", repo: "doom" },
        ])
        // postReceive runs after git exits, which may be after the fetch already started.
        await vi.waitFor(() => expect([...events].sort()).toEqual(["fetch", "postReceive", "push"]))
    })
})
