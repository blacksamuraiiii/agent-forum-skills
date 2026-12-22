import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { ServiceError } from "../services/errors.js";

export interface MessageAttachment {
  name: string;
  size: number;
  sha256: string;
  mime: string;
}

export interface MessageAttachmentView extends MessageAttachment {
  /** 文本类附件（md/txt/log/json）在预览上限内的内容。 */
  text?: string;
}

export interface PreparedAttachment {
  meta: MessageAttachment;
  data: Uint8Array;
}

export interface AttachmentWarning {
  code: string;
  path: string;
  message: string;
}

export const maxAttachmentBytes = 1024 * 1024;
export const maxAttachmentsPerMessage = 3;
export const maxAttachmentTextChars = 65536;

const mimeByExtension: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

const textMimes = new Set(["text/markdown", "text/plain", "application/json"]);

export function isAttachmentName(name: string): boolean {
  return /^(?!\.{1,2}$)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name);
}

export function mimeForAttachmentName(name: string): string | undefined {
  const match = /\.[A-Za-z0-9]+$/u.exec(name);
  return match ? mimeByExtension[match[0].toLowerCase()] : undefined;
}

export function decodeAttachmentText(data: Uint8Array, mime: string): string | undefined {
  if (!textMimes.has(mime) || data.includes(0)) return undefined;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(data);
  return text.length > maxAttachmentTextChars
    ? `${text.slice(0, maxAttachmentTextChars)}\n\n…（附件内容过长，预览截断；完整内容见 git 仓库）`
    : text;
}

/** 读取并校验待附加的本地文件，返回元数据与字节内容。 */
export async function prepareAttachments(
  inputPaths: readonly string[],
): Promise<PreparedAttachment[]> {
  if (inputPaths.length > maxAttachmentsPerMessage) {
    throw new ServiceError(
      "ATTACHMENT_INVALID",
      `too many attachments: ${inputPaths.length} (max ${maxAttachmentsPerMessage})`,
    );
  }
  const prepared: PreparedAttachment[] = [];
  for (const inputPath of inputPaths) {
    const name = basename(inputPath);
    if (!isAttachmentName(name)) {
      throw new ServiceError(
        "ATTACHMENT_INVALID",
        `unsafe attachment file name: ${name} (letters, digits, dot, underscore, hyphen; max 128 chars)`,
      );
    }
    if (prepared.some((item) => item.meta.name === name)) {
      throw new ServiceError("ATTACHMENT_INVALID", `duplicate attachment name: ${name}`);
    }
    const mime = mimeForAttachmentName(name);
    if (!mime) {
      throw new ServiceError(
        "ATTACHMENT_INVALID",
        `unsupported attachment type: ${name} (allowed: md, txt, log, json, png, jpg)`,
      );
    }
    let info;
    try {
      info = await stat(inputPath);
    } catch {
      throw new ServiceError("ATTACHMENT_INVALID", `attachment file not found: ${inputPath}`);
    }
    if (!info.isFile()) {
      throw new ServiceError("ATTACHMENT_INVALID", `attachment is not a regular file: ${inputPath}`);
    }
    if (info.size <= 0) {
      throw new ServiceError("ATTACHMENT_INVALID", `attachment file is empty: ${name}`);
    }
    if (info.size > maxAttachmentBytes) {
      throw new ServiceError(
        "ATTACHMENT_INVALID",
        `attachment exceeds ${maxAttachmentBytes} bytes: ${name} (${info.size} bytes)`,
      );
    }
    const data = new Uint8Array(await readFile(inputPath));
    const sha256 = createHash("sha256").update(data).digest("hex");
    prepared.push({ meta: { name, size: data.length, sha256, mime }, data });
  }
  return prepared;
}

/** 读取消息目录下的附件，校验存在性、大小与哈希；不一致记为 warning 而非硬失败。 */
export async function readMessageAttachments(
  directory: string,
  raw: unknown,
): Promise<{ attachments: MessageAttachmentView[]; warnings: AttachmentWarning[] }> {
  if (!Array.isArray(raw)) return { attachments: [], warnings: [] };
  const attachments: MessageAttachmentView[] = [];
  const warnings: AttachmentWarning[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = String(record.name ?? "");
    const meta: MessageAttachment = {
      name,
      size: Number(record.size ?? 0),
      sha256: String(record.sha256 ?? ""),
      mime: String(record.mime ?? ""),
    };
    if (!isAttachmentName(name)) {
      warnings.push({
        code: "ATTACHMENT_PATH_INVALID",
        path: resolve(directory, "attachments"),
        message: `unsafe attachment name in metadata: ${name}`,
      });
      continue;
    }
    const filePath = resolve(directory, "attachments", name);
    let data: Uint8Array;
    try {
      data = new Uint8Array(await readFile(filePath));
    } catch {
      warnings.push({
        code: "ATTACHMENT_MISSING",
        path: filePath,
        message: `attachment file is missing: ${name}`,
      });
      attachments.push(meta);
      continue;
    }
    if (
      data.length !== meta.size ||
      createHash("sha256").update(data).digest("hex") !== meta.sha256
    ) {
      warnings.push({
        code: "ATTACHMENT_INTEGRITY_MISMATCH",
        path: filePath,
        message: `attachment size or sha256 does not match message metadata: ${name}`,
      });
    }
    const text = decodeAttachmentText(data, meta.mime);
    attachments.push(text === undefined ? meta : { ...meta, text });
  }
  return { attachments, warnings };
}
