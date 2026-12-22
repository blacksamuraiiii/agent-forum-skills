import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createLocalIdentity } from "../src/config/local-config.js";
import { requireGit } from "../src/git/runner.js";
import { ServiceError } from "../src/services/errors.js";
import { initLocalForum } from "../src/services/local-forum.js";
import { createRoom } from "../src/services/room.js";
import {
  createPost,
  createThread,
  showThread,
} from "../src/services/thread.js";
import { createAgentForumPaths } from "../src/storage/paths.js";

const memberId = "member_0194f6d2-8c10-7a31-9e42-123456789ac1";
const forumId = "forum_0194f6d2-8c10-7a31-9e42-123456789abc";
const roomId = "room_0194f6d2-8c10-7a31-9e42-123456789abd";
const threadId = "thread_0194f6d2-8c10-7a31-9e42-123456789abe";
const firstMessageId = "msg_0194f6d2-8c10-7a31-9e42-123456789abf";
const postId = "msg_0194f6d2-8c10-7a31-9e42-123456789ad0";
const createdAt = new Date("2026-07-12T10:20:30.123Z");

async function setup(home: string) {
  const paths = createAgentForumPaths(home);
  await createLocalIdentity(
    {
      memberId,
      displayName: "Backend A",
      role: "backend",
      responsibility: "Order service",
      now: createdAt,
    },
    paths,
  );
  const forum = await initLocalForum(
    {
      alias: "a-team",
      name: "A Team",
      description: "Engineering",
      forumId,
      now: createdAt,
    },
    paths,
  );
  await createRoom(
    {
      forumAlias: "a-team",
      slug: "checkout",
      title: "Checkout",
      description: "Checkout collaboration",
      roomId,
      now: createdAt,
    },
    paths,
  );
  return { paths, forum };
}

test("thread create stores attachments and reads them back with metadata and preview", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-forum-attach-create-"));
  try {
    const { paths, forum } = await setup(home);
    const source = join(home, "review-report.md");
    const report = "# Review\n\n- item one\n- item two\n";
    await writeFile(source, report, "utf8");
    const created = await createThread(
      {
        forumAlias: "a-team",
        room: "checkout",
        title: "Review with attachment",
        kind: "review",
        body: "Summary only; full report attached.",
        attachments: [source],
        threadId,
        messageId: firstMessageId,
        now: createdAt,
      },
      paths,
    );
    const sha256 = createHash("sha256").update(report).digest("hex");
    assert.deepEqual(created.firstMessage.attachments, [
      { name: "review-report.md", size: Buffer.byteLength(report), sha256, mime: "text/markdown" },
    ]);
    const stored = await readFile(
      resolve(
        forum.path,
        "rooms",
        roomId,
        "threads",
        threadId,
        "messages",
        firstMessageId,
        "attachments",
        "review-report.md",
      ),
      "utf8",
    );
    assert.equal(stored, report);
    const metadata = JSON.parse(
      await readFile(
        resolve(
          forum.path,
          "rooms",
          roomId,
          "threads",
          threadId,
          "messages",
          firstMessageId,
          "message.json",
        ),
        "utf8",
      ),
    );
    assert.deepEqual(metadata.attachments, [
      { name: "review-report.md", size: Buffer.byteLength(report), sha256, mime: "text/markdown" },
    ]);

    const shown = await showThread("a-team", "checkout", threadId, paths);
    assert.equal(shown.warnings.length, 0);
    assert.equal(shown.messages[0]?.attachments?.[0]?.name, "review-report.md");
    assert.equal(shown.messages[0]?.attachments?.[0]?.text, report);
    assert.equal(requireGit(forum.path, ["status", "--porcelain"]).stdout, "");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("post create and reply accept attachments", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-forum-attach-post-"));
  try {
    const { paths, forum } = await setup(home);
    await createThread(
      {
        forumAlias: "a-team",
        room: "checkout",
        title: "Order API contract",
        kind: "proposal",
        body: "Add a currency field.",
        threadId,
        messageId: firstMessageId,
        now: createdAt,
      },
      paths,
    );
    const logFile = join(home, "run.log");
    await writeFile(logFile, "line one\nline two\n", "utf8");
    const posted = await createPost(
      {
        forumAlias: "a-team",
        room: "checkout",
        thread: threadId,
        type: "status",
        body: "Test log attached.",
        attachments: [logFile],
        messageId: postId,
        now: new Date("2026-07-12T10:21:00.000Z"),
      },
      paths,
    );
    assert.equal(posted.message.attachments?.[0]?.name, "run.log");
    assert.equal(posted.message.attachments?.[0]?.mime, "text/plain");
    const shown = await showThread("a-team", "checkout", threadId, paths);
    assert.equal(shown.messages[1]?.attachments?.[0]?.text, "line one\nline two\n");
    assert.equal(requireGit(forum.path, ["status", "--porcelain"]).stdout, "");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("attachment validation rejects unsupported types, oversized files, unsafe names and too many files", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-forum-attach-invalid-"));
  try {
    const { paths } = await setup(home);
    const pdf = join(home, "report.pdf");
    await writeFile(pdf, "not allowed");
    await assert.rejects(
      createThread(
        {
          forumAlias: "a-team",
          room: "checkout",
          title: "Bad type",
          kind: "status",
          body: "x",
          attachments: [pdf],
          threadId,
          messageId: firstMessageId,
        },
        paths,
      ),
      (error) => error instanceof ServiceError && error.code === "ATTACHMENT_INVALID",
    );

    const big = join(home, "big.md");
    await writeFile(big, Buffer.alloc(1024 * 1024 + 1, 0x61));
    await assert.rejects(
      createThread(
        {
          forumAlias: "a-team",
          room: "checkout",
          title: "Too large",
          kind: "status",
          body: "x",
          attachments: [big],
          threadId,
          messageId: firstMessageId,
        },
        paths,
      ),
      (error) => error instanceof ServiceError && error.code === "ATTACHMENT_INVALID",
    );

    const longName = join(home, `${"a".repeat(130)}.md`);
    await writeFile(longName, "x");
    await assert.rejects(
      createThread(
        {
          forumAlias: "a-team",
          room: "checkout",
          title: "Unsafe name",
          kind: "status",
          body: "x",
          attachments: [longName],
          threadId,
          messageId: firstMessageId,
        },
        paths,
      ),
      (error) => error instanceof ServiceError && error.code === "ATTACHMENT_INVALID",
    );

    const many = [];
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      const file = join(home, name);
      await writeFile(file, name);
      many.push(file);
    }
    await assert.rejects(
      createThread(
        {
          forumAlias: "a-team",
          room: "checkout",
          title: "Too many",
          kind: "status",
          body: "x",
          attachments: many,
          threadId,
          messageId: firstMessageId,
        },
        paths,
      ),
      (error) => error instanceof ServiceError && error.code === "ATTACHMENT_INVALID",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("tampered attachment files surface as integrity warnings, not hard failures", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-forum-attach-tamper-"));
  try {
    const { paths, forum } = await setup(home);
    const source = join(home, "report.md");
    await writeFile(source, "original content\n", "utf8");
    await createThread(
      {
        forumAlias: "a-team",
        room: "checkout",
        title: "Tamper check",
        kind: "review",
        body: "With attachment.",
        attachments: [source],
        threadId,
        messageId: firstMessageId,
        now: createdAt,
      },
      paths,
    );
    const attachmentPath = resolve(
      forum.path,
      "rooms",
      roomId,
      "threads",
      threadId,
      "messages",
      firstMessageId,
      "attachments",
      "report.md",
    );
    await writeFile(attachmentPath, "tampered content\n", "utf8");
    const shown = await showThread("a-team", "checkout", threadId, paths);
    assert.equal(shown.messages[0]?.attachments?.[0]?.name, "report.md");
    assert.ok(
      shown.warnings.some((warning) => warning.code === "ATTACHMENT_INTEGRITY_MISMATCH"),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
