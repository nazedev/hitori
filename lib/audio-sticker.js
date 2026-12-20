import { prepareWAMessageMedia, generateWAMessageFromContent, generateWAMessageContent, proto, downloadMediaMessage, downloadContentFromMessage } from "baileys";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileTypeFromBuffer } from "file-type";
import { getBuffer, fixBytes } from "./function.js";

const execFileAsync = promisify(execFile);
const getAudioStickerTempDir = () => {
	const dir = path.resolve(process.cwd(), "database/temp");
	try {
		if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true });
		return dir;
	} catch {
		return os.tmpdir();
	}
};
const runFfmpeg = async (args) => {
	try {
		return await execFileAsync("ffmpeg", args, { timeout: 120000 });
	} catch (err) {
		if (String(err?.stderr || err?.message || "").includes("Unrecognized option 'fps_mode'")) {
			const legacyArgs = args.map((v, i) => (v === "-fps_mode" ? "-vsync" : args[i - 1] === "-fps_mode" ? "0" : v));
			return await execFileAsync("ffmpeg", legacyArgs, { timeout: 120000 });
		}
		throw err;
	}
};
const MAX_DURATION = 60;
const SESSION_SECONDS = 60;
const MAX_WEBP_BYTES = 850 * 1024;
const ALBUM_TTL = 10 * 60 * 1000;

if (!globalThis.__audioStickerSessions) {
	globalThis.__audioStickerSessions = new Map();
}
if (!globalThis.__audioStickerAlbums) {
	globalThis.__audioStickerAlbums = new Map();
}
if (!globalThis.__audioStickerBursts) {
	globalThis.__audioStickerBursts = new Map();
}

const sessions = globalThis.__audioStickerSessions;
const albumStore = globalThis.__audioStickerAlbums;
const burstStore = globalThis.__audioStickerBursts;

function cleanupExpiredStores() {
	const now = Date.now();
	for (const [k, v] of albumStore) {
		if (!v || v.expiresAt <= now) albumStore.delete(k);
	}
	for (const [k, v] of burstStore) {
		if (!v || v.expiresAt <= now) burstStore.delete(k);
	}
}

function patchProtoInstance(p) {
	const M = p?.Message;
	if (!M || M.__audioStickerPatchedV2) return;

	if (M.StickerMessage) {
		const prevStickerEncode = M.StickerMessage.encode;
		M.StickerMessage.encode = function encode(message, writer) {
			const audio = message?.audioMessage;
			const hadAudio = Boolean(audio && Object.prototype.hasOwnProperty.call(message, "audioMessage"));
			if (hadAudio) delete message.audioMessage;
			try {
				const w = prevStickerEncode.call(this, message, writer);
				if (audio && M.AudioMessage) {
					M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim();
				}
				return w;
			} finally {
				if (hadAudio) message.audioMessage = audio;
			}
		};

		if (typeof M.StickerMessage.fromObject === "function") {
			const prevStickerFromObj = M.StickerMessage.fromObject;
			M.StickerMessage.fromObject = function fromObject(object) {
				const msg = prevStickerFromObj.call(this, object);
				if (object?.audioMessage) {
					msg.audioMessage = M.AudioMessage?.fromObject ? M.AudioMessage.fromObject(object.audioMessage) : object.audioMessage;
				}
				return msg;
			};
		}
	}

	const prevMsgEncode = M.encode;
	M.encode = function encode(message, writer) {
		const asm = message?.audioStickerMessage;
		const hadSticker = Boolean(asm && Object.prototype.hasOwnProperty.call(message, "stickerMessage"));
		const prevSticker = hadSticker ? message.stickerMessage : undefined;
		const hadAsm = Boolean(asm && Object.prototype.hasOwnProperty.call(message, "audioStickerMessage"));
		if (hadSticker) delete message.stickerMessage;
		if (hadAsm) delete message.audioStickerMessage;
		try {
			const w = prevMsgEncode.call(this, message, writer);
			if (asm && M.FutureProofMessage) {
				M.FutureProofMessage.encode(asm, w.uint32(1074).fork()).ldelim();
			}
			return w;
		} finally {
			if (hadSticker) message.stickerMessage = prevSticker;
			if (hadAsm) message.audioStickerMessage = asm;
		}
	};

	if (typeof M.fromObject === "function") {
		const prevMsgFromObj = M.fromObject;
		M.fromObject = function fromObject(object) {
			const msg = prevMsgFromObj.call(this, object);
			if (object?.audioStickerMessage) {
				const inner = object.audioStickerMessage.message || object.audioStickerMessage;
				if (inner?.stickerMessage && object.audioStickerMessage.message?.stickerMessage?.audioMessage) {
					inner.stickerMessage.audioMessage = object.audioStickerMessage.message.stickerMessage.audioMessage;
				}
				msg.audioStickerMessage = { message: inner };
				delete msg.stickerMessage;
				if (inner && typeof inner === "object") {
					Object.setPrototypeOf(msg, inner);
				}
			}
			return msg;
		};
	}

	M.__audioStickerPatchedV2 = true;
}

async function ensurePatched() {
	patchProtoInstance(proto);
}

function getSessionKey(m) {
	return `${m.chat}:${m.sender}`;
}

function clearUserSession(key) {
	const existing = sessions.get(key);
	if (existing?.timer) clearTimeout(existing.timer);
	sessions.delete(key);
}

function getNodeRawMessage(node) {
	if (!node) return {};
	if (node.message && typeof node.message === "object") return node.message;
	if (typeof node.fakeObj === "function") {
		try {
			const f = node.fakeObj();
			if (f?.message) return f.message;
		} catch {}
	} else if (node.fakeObj?.message) {
		return node.fakeObj.message;
	}
	return {};
}

function unwrapMessageContainer(raw) {
	let cur = raw;
	for (let i = 0; i < 6 && cur; i++) {
		const next = cur.ephemeralMessage?.message || cur.viewOnceMessageV2?.message || cur.viewOnceMessageV2Extension?.message || cur.viewOnceMessage?.message || cur.documentWithCaptionMessage?.message || cur.editedMessage?.message;
		if (!next) break;
		cur = next;
	}
	return cur || {};
}

function extractParentAlbumId(node) {
	const raw = getNodeRawMessage(node);
	const container = unwrapMessageContainer(raw);
	const ctxInfo = raw?.messageContextInfo || container?.messageContextInfo || container?.imageMessage?.contextInfo || container?.videoMessage?.contextInfo || container?.audioMessage?.contextInfo || node?.msg?.contextInfo || {};

	const assoc = ctxInfo?.messageAssociation || raw?.messageContextInfo?.messageAssociation || container?.messageContextInfo?.messageAssociation || null;

	return assoc?.parentMessageKey?.id || null;
}

function detectMediaInfo(node) {
	if (!node) return { kind: null, mime: "", seconds: 0, mediaObj: null, dlType: null, isAlbum: false };

	const raw = getNodeRawMessage(node);
	const container = unwrapMessageContainer(raw);
	const mtype = node.mtype || node.type || Object.keys(container).find((k) => /albumMessage|imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)) || "";

	if (/albumMessage/i.test(mtype) || container.albumMessage) {
		return {
			kind: "album",
			mime: "application/x-album",
			seconds: 0,
			mediaObj: container.albumMessage || node.msg,
			dlType: null,
			isAlbum: true,
		};
	}

	const directMsg = node.msg && typeof node.msg === "object" && (node.msg.mediaKey || node.msg.url || node.msg.directPath || node.msg.mimetype) ? node.msg : null;

	const mediaObj = directMsg || container[mtype] || container.videoMessage || container.imageMessage || container.stickerMessage || container.audioMessage || container.documentMessage || (node.mediaKey || node.url || node.directPath ? node : null);

	const mime = String(node.mimetype || mediaObj?.mimetype || "").toLowerCase();
	const seconds = Number(mediaObj?.seconds || node.seconds || node.msg?.seconds || 0);

	if (/video/i.test(mime) || /videoMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? "document" : "video";
		return { kind: "video", mime: mime || "video/mp4", seconds, mediaObj, dlType, isAlbum: false };
	}
	if (/webp/i.test(mime) || /stickerMessage/i.test(mtype)) {
		const isAnim = Boolean(mediaObj?.isAnimated);
		return { kind: "webp", mime: "image/webp", seconds, isAnimated: isAnim, mediaObj, dlType: "sticker", isAlbum: false };
	}
	if (/image/i.test(mime) || /imageMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? "document" : "image";
		return { kind: "image", mime: mime || "image/jpeg", seconds: 0, mediaObj, dlType, isAlbum: false };
	}
	if (/audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) || /audioMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? "document" : "audio";
		return { kind: "audio", mime: mime || "audio/mpeg", seconds, mediaObj, dlType, isAlbum: false };
	}
	return { kind: null, mime: "", seconds: 0, mediaObj: null, dlType: null, isAlbum: false };
}

function collectChatStoreMessages(client, chat) {
	const list = [];
	const pushBucket = (bucket) => {
		if (!bucket) return;
		if (Array.isArray(bucket)) {
			list.push(...bucket);
		} else if (bucket instanceof Map) {
			list.push(...bucket.values());
		} else if (Array.isArray(bucket.array)) {
			list.push(...bucket.array);
		} else if (typeof bucket.all === "function") {
			list.push(...bucket.all());
		} else if (typeof bucket === "object") {
			list.push(...Object.values(bucket));
		}
	};

	pushBucket(client?.chats?.[chat]?.messages);
	pushBucket(client?.store?.messages?.[chat]);
	pushBucket(global?.store?.messages?.[chat]);
	pushBucket(client?.messages?.[chat]);
	return list;
}

function hydrateAlbumFromStore(client, chat, parentId, quoted) {
	let entry = albumStore.get(parentId);
	if (!entry) {
		entry = {
			parentId,
			isNativeAlbum: true,
			items: [],
			lazyVideoGrid: null,
			expiresAt: Date.now() + ALBUM_TTL,
		};
	}

	const existingIds = new Set(entry.items.map((x) => x.msgId));

	if (Array.isArray(quoted?.albumItems)) {
		for (const item of quoted.albumItems) {
			const id = item?.key?.id || item?.id;
			if (!id || existingIds.has(id)) continue;
			const info = detectMediaInfo(item);
			if (info.kind === "image" || info.kind === "video" || info.kind === "webp" || info.kind === "audio") {
				entry.items.push({
					msgId: id,
					node: item,
					info,
					ts: Number(item?.messageTimestamp || 0),
				});
				existingIds.add(id);
			}
		}
	}

	const storeMessages = collectChatStoreMessages(client, chat);
	for (const msg of storeMessages) {
		const id = msg?.key?.id || msg?.id;
		if (!id || existingIds.has(id)) continue;
		const assocParentId = extractParentAlbumId(msg);
		if (assocParentId !== parentId) continue;
		const info = detectMediaInfo(msg);
		if (info.kind === "image" || info.kind === "video" || info.kind === "webp" || info.kind === "audio") {
			entry.items.push({
				msgId: id,
				node: msg,
				info,
				ts: Number(msg?.messageTimestamp || 0),
			});
			existingIds.add(id);
		}
	}

	entry.items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
	if (entry.items.length > 10) entry.items = entry.items.slice(0, 10);
	entry.expiresAt = Date.now() + ALBUM_TTL;

	albumStore.set(parentId, entry);
	for (const it of entry.items) {
		albumStore.set(it.msgId, entry);
	}

	return entry;
}

function trackIncomingAlbumMedia(m) {
	cleanupExpiredStores();
	const msgId = m?.key?.id || m?.id;
	if (!msgId) return;

	const info = detectMediaInfo(m);
	const burstKey = `${m.chat}:${m.sender}`;

	if (info.isAlbum) {
		const existing = albumStore.get(msgId);
		const entry = existing || {
			parentId: msgId,
			isNativeAlbum: true,
			items: [],
			lazyVideoGrid: null,
			expiresAt: Date.now() + ALBUM_TTL,
		};
		entry.isNativeAlbum = true;
		entry.expiresAt = Date.now() + ALBUM_TTL;
		albumStore.set(msgId, entry);
		burstStore.set(burstKey, {
			parentId: msgId,
			expiresAt: Date.now() + 10000,
		});
		return;
	}

	if (info.kind !== "image" && info.kind !== "video" && info.kind !== "webp" && info.kind !== "audio") return;

	const assocParentId = extractParentAlbumId(m);
	const activeBurst = burstStore.get(burstKey);
	const targetParentId = assocParentId || (activeBurst && activeBurst.expiresAt > Date.now() ? activeBurst.parentId : null);

	if (!targetParentId) return;

	let entry = albumStore.get(targetParentId);
	if (!entry) {
		entry = {
			parentId: targetParentId,
			isNativeAlbum: true,
			items: [],
			lazyVideoGrid: null,
			expiresAt: Date.now() + ALBUM_TTL,
		};
		albumStore.set(targetParentId, entry);
	}

	const itemRecord = {
		msgId,
		node: m,
		info,
		ts: Number(m?.messageTimestamp || Math.floor(Date.now() / 1000)),
	};

	if (!entry.items.some((x) => x.msgId === msgId) && entry.items.length < 10) {
		entry.items.push(itemRecord);
	}
	entry.expiresAt = Date.now() + ALBUM_TTL;
	albumStore.set(msgId, entry);
	if (activeBurst) activeBurst.expiresAt = Date.now() + 6000;
}

function getQuotedAlbumEntry(quoted, client, chat) {
	if (!quoted) return null;
	const qId = quoted.key?.id || quoted.id || quoted.stanzaId;
	if (!qId) return null;

	const isQuotedAlbumMsg = detectMediaInfo(quoted).isAlbum;
	const assocParentId = extractParentAlbumId(quoted);

	let entry = albumStore.get(qId) || (assocParentId ? albumStore.get(assocParentId) : null);

	if (isQuotedAlbumMsg) {
		entry = hydrateAlbumFromStore(client, chat, qId, quoted);
		return entry;
	}

	if (assocParentId) {
		entry = hydrateAlbumFromStore(client, chat, assocParentId, quoted);
		if (entry?.lazyVideoGrid || entry?.items?.length > 1) return entry;
	}

	if (entry?.lazyVideoGrid) return entry;
	if (entry?.isNativeAlbum && entry?.items?.length > 1) return entry;
	return null;
}

async function downloadBuffer(node, info, client) {
	if (!node) return null;

	if (info?.mediaObj && info?.dlType && (info.mediaObj.mediaKey || info.mediaObj.directPath || info.mediaObj.url)) {
		try {
			const fixedMedia = {
				...info.mediaObj,
				...(info.mediaObj.mediaKey ? { mediaKey: fixBytes(info.mediaObj.mediaKey) } : {}),
				...(info.mediaObj.fileSha256 ? { fileSha256: fixBytes(info.mediaObj.fileSha256) } : {}),
				...(info.mediaObj.fileEncSha256 ? { fileEncSha256: fixBytes(info.mediaObj.fileEncSha256) } : {}),
			};
			const stream = await downloadContentFromMessage(fixedMedia, info.dlType);
			const chunks = [];
			for await (const chunk of stream) {
				chunks.push(chunk);
			}
			const buf = Buffer.concat(chunks);
			if (buf.length > 64) return buf;
		} catch {}
	}

	if (typeof client?.downloadMediaMessage === "function") {
		try {
			const target = info?.mediaObj || node.msg || node;
			const buf = await client.downloadMediaMessage(target);
			if (Buffer.isBuffer(buf) && buf.length > 64) return buf;
		} catch {}
	}

	const rawMsg = getNodeRawMessage(node);
	if (rawMsg && Object.keys(rawMsg).length) {
		try {
			const msgObj = { key: node.key || { remoteJid: node.chat || "status@broadcast", id: node.id || "0" }, message: rawMsg };
			const buf = await downloadMediaMessage(
				msgObj,
				"buffer",
				{},
				{
					logger: { info: () => {}, error: () => {}, warn: () => {} },
					reuploadRequest: client?.updateMediaMessage,
				},
			);
			if (buf?.length > 64) return buf;
		} catch {}
	}

	if (typeof node.download === "function") {
		try {
			const buf = await node.download();
			if (Buffer.isBuffer(buf) && buf.length > 64) return buf;
		} catch {}
	}

	return null;
}

function streamToBuffer(stream) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		stream.on("end", () => resolve(Buffer.concat(chunks)));
		stream.on("error", reject);
	});
}

async function resolveInputBuffer(input) {
	if (!input) return null;
	if (Buffer.isBuffer(input)) return input;
	if (input instanceof Uint8Array) return Buffer.from(input);
	if (typeof input.pipe === "function") return await streamToBuffer(input);
	if (typeof input === "object" && typeof input.url === "string") {
		return await resolveInputBuffer(input.url);
	}
	if (typeof input === "string") {
		if (/^data:.*?\/.*?;base64,/i.test(input)) {
			return Buffer.from(input.split(",")[1], "base64");
		}
		if (/^https?:\/\//i.test(input)) {
			const res = await getBuffer(input);
			if (!Buffer.isBuffer(res)) throw res instanceof Error ? res : new Error("Gagal mengunduh media dari URL");
			return res;
		}
		if (fsSync.existsSync(input)) {
			return fsSync.readFileSync(input);
		}
	}
	throw new Error("Format input media tidak didukung");
}

function buildExifPayload(packname, author) {
	const json = {
		"sticker-pack-id": "com.hitori.audiosticker",
		"sticker-pack-name": String(packname ?? ""),
		"sticker-pack-publisher": String(author ?? ""),
		emojis: ["🔊"],
	};
	const exifAttr = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
	const jsonBuff = Buffer.from(JSON.stringify(json), "utf-8");
	const exif = Buffer.concat([exifAttr, jsonBuff]);
	exif.writeUIntLE(jsonBuff.length, 14, 4);
	return exif;
}

function injectExifRiffFallback(webpBuffer, exifData) {
	if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 16 || webpBuffer.toString("ascii", 0, 4) !== "RIFF" || webpBuffer.toString("ascii", 8, 12) !== "WEBP") {
		return webpBuffer;
	}

	const chunks = [];
	let offset = 12;
	let hasVp8x = false;
	let isAnim = false;

	while (offset + 8 <= webpBuffer.length) {
		const id = webpBuffer.toString("ascii", offset, offset + 4);
		const size = webpBuffer.readUInt32LE(offset + 4);
		const padded = size + (size % 2);
		const end = Math.min(webpBuffer.length, offset + 8 + padded);
		const rawChunk = Buffer.from(webpBuffer.subarray(offset, end));

		if (id === "VP8X") hasVp8x = true;
		if (id === "ANIM" || id === "ANMF") isAnim = true;
		if (id !== "EXIF") chunks.push({ id, rawChunk });

		offset = end;
	}

	if (!hasVp8x) {
		const vp8x = Buffer.alloc(18);
		vp8x.write("VP8X", 0, 4, "ascii");
		vp8x.writeUInt32LE(10, 4);
		vp8x[8] = 0x18;
		vp8x.writeUIntLE(511, 12, 3);
		vp8x.writeUIntLE(511, 15, 3);
		chunks.unshift({ id: "VP8X", rawChunk: vp8x });
	} else {
		const vp8xEntry = chunks.find((c) => c.id === "VP8X");
		if (vp8xEntry && vp8xEntry.rawChunk.length >= 18) {
			vp8xEntry.rawChunk[8] |= 0x08;
			if (isAnim) vp8xEntry.rawChunk[8] |= 0x02;
		}
	}

	const padByte = exifData.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
	const exifHeader = Buffer.alloc(8);
	exifHeader.write("EXIF", 0, 4, "ascii");
	exifHeader.writeUInt32LE(exifData.length, 4);
	chunks.push({ id: "EXIF", rawChunk: Buffer.concat([exifHeader, exifData, padByte]) });

	const body = Buffer.concat(chunks.map((c) => c.rawChunk));
	const header = Buffer.alloc(12);
	header.write("RIFF", 0, 4, "ascii");
	header.writeUInt32LE(body.length + 4, 4);
	header.write("WEBP", 8, 4, "ascii");

	return Buffer.concat([header, body]);
}

async function addStickerExif(webpBuffer, packname, author) {
	const exifData = buildExifPayload(packname, author);
	try {
		const webpMod = await import("node-webpmux");
		const WebpImage = webpMod.default?.Image || webpMod.Image || webpMod.default;
		if (WebpImage) {
			const img = new WebpImage();
			await img.load(webpBuffer);
			img.exif = exifData;
			return await img.save(null);
		}
	} catch {}
	return injectExifRiffFallback(webpBuffer, exifData);
}

function isWebpAnimated(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
	if (buf.toString("ascii", 12, 16) === "VP8X" && (buf[20] & 0x02) !== 0) return true;
	return buf.includes(Buffer.from("ANIM"));
}

function getSmartVideoStages(durationSec) {
	const d = Math.max(1, Math.min(MAX_DURATION, Number(durationSec) || 12));
	if (d <= 6) {
		return [
			{ fps: 16, qv: 44, maxDur: d },
			{ fps: 14, qv: 28, maxDur: d },
			{ fps: 12, qv: 16, maxDur: d },
			{ fps: 10, qv: 8, maxDur: d },
		];
	}
	if (d <= 12) {
		return [
			{ fps: 14, qv: 32, maxDur: d },
			{ fps: 12, qv: 20, maxDur: d },
			{ fps: 10, qv: 12, maxDur: d },
			{ fps: 8, qv: 6, maxDur: d },
		];
	}
	if (d <= 18) {
		return [
			{ fps: 12, qv: 22, maxDur: d },
			{ fps: 10, qv: 14, maxDur: d },
			{ fps: 8, qv: 8, maxDur: d },
			{ fps: 8, qv: 5, maxDur: 14 },
		];
	}
	if (d <= 30) {
		return [
			{ fps: 10, qv: 16, maxDur: d },
			{ fps: 8, qv: 10, maxDur: d },
			{ fps: 7, qv: 6, maxDur: d },
			{ fps: 6, qv: 4, maxDur: 20 },
		];
	}
	return [
		{ fps: 8, qv: 12, maxDur: d },
		{ fps: 6, qv: 8, maxDur: d },
		{ fps: 5, qv: 5, maxDur: d },
		{ fps: 5, qv: 3, maxDur: 30 },
		{ fps: 5, qv: 2, maxDur: 18 },
	];
}

async function videoBufferToAnimatedWebp(buffer, startSec = 0, durationSec = MAX_DURATION) {
	const tmpId = randomBytes(6).toString("hex");
	const tmpDir = getAudioStickerTempDir();
	const inPath = path.join(tmpDir, `as_vid_${tmpId}.mp4`);
	const outPath = path.join(tmpDir, `as_out_${tmpId}.webp`);

	const encodeAttempt = async (fps, qv, clipDur) => {
		const vf = [`fps=${fps}:round=near`, `hqdn3d=2:2:3:3`, `scale=512:512:force_original_aspect_ratio=decrease:flags=bicubic`, `format=rgba`, `pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000`, `setsar=1`].join(",");

		const args = ["-y", "-threads", "0"];
		if (startSec > 0) args.push("-ss", String(startSec));
		args.push("-i", inPath, "-t", String(clipDur), "-vf", vf, "-c:v", "libwebp", "-lossless", "0", "-compression_level", "3", "-q:v", String(qv), "-loop", "0", "-preset", "picture", "-an", "-fps_mode", "passthrough", outPath);

		await runFfmpeg(args);
		return await fs.readFile(outPath);
	};

	try {
		await fs.writeFile(inPath, buffer);
		const stages = getSmartVideoStages(durationSec);
		let webp = null;

		for (const stage of stages) {
			webp = await encodeAttempt(stage.fps, stage.qv, stage.maxDur);
			if (webp.length <= MAX_WEBP_BYTES) break;
		}

		return webp;
	} finally {
		await fs.unlink(inPath).catch(() => {});
		await fs.unlink(outPath).catch(() => {});
	}
}

async function imageBufferToWebp(buffer) {
	try {
		const sharp = (await import("sharp")).default;
		return await sharp(buffer, { animated: true })
			.rotate()
			.resize(512, 512, {
				fit: "contain",
				kernel: "lanczos3",
				background: { r: 0, g: 0, b: 0, alpha: 0 },
			})
			.webp({ quality: 84, effort: 2 })
			.toBuffer();
	} catch {
		const tmpId = randomBytes(6).toString("hex");
		const tmpDir = getAudioStickerTempDir();
		const inPath = path.join(tmpDir, `as_img_${tmpId}.bin`);
		const outPath = path.join(tmpDir, `as_img_out_${tmpId}.webp`);
		try {
			await fs.writeFile(inPath, buffer);
			await runFfmpeg([
				"-y",
				"-threads",
				"0",
				"-i",
				inPath,
				"-vf",
				"scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1",
				"-c:v",
				"libwebp",
				"-lossless",
				"0",
				"-compression_level",
				"2",
				"-q:v",
				"84",
				"-an",
				outPath,
			]);
			return await fs.readFile(outPath);
		} finally {
			await fs.unlink(inPath).catch(() => {});
			await fs.unlink(outPath).catch(() => {});
		}
	}
}

async function buildStickerWithExif(buffer, kind, packname, author, startSec = 0, durationSec = MAX_DURATION) {
	let rawWebp = buffer;
	if (kind === "video") {
		rawWebp = await videoBufferToAnimatedWebp(buffer, startSec, durationSec);
	} else if (kind === "image") {
		rawWebp = await imageBufferToWebp(buffer);
	} else if (kind === "webp") {
		if (!isWebpAnimated(buffer)) {
			rawWebp = await imageBufferToWebp(buffer);
		}
	}
	return await addStickerExif(rawWebp, packname, author);
}

function parseFfmpegDuration(stderrText) {
	const matches = [...String(stderrText || "").matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
	if (!matches.length) return 0;
	const last = matches[matches.length - 1];
	const sec = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
	return Number.isFinite(sec) ? sec : 0;
}

function generateWaveform(seedBuf, length = 64) {
	const wf = Buffer.alloc(length);
	for (let i = 0; i < length; i++) {
		const b = seedBuf && seedBuf.length ? seedBuf[(i * 19 + 7) % seedBuf.length] : i * 11;
		wf[i] = 18 + (b % 76);
	}
	return wf;
}

async function convertToOggOpus(buffer, ext = "mp3", startSec = 0, durationSec = MAX_DURATION) {
	const tmpId = randomBytes(6).toString("hex");
	const tmpDir = getAudioStickerTempDir();
	const inPath = path.join(tmpDir, `ptt_in_${tmpId}.${ext}`);
	const outPath = path.join(tmpDir, `ptt_out_${tmpId}.ogg`);
	try {
		await fs.writeFile(inPath, buffer);
		const args = ["-y", "-threads", "0"];
		if (startSec > 0) args.push("-ss", String(startSec));
		args.push(
			"-i",
			inPath,
			"-vn",
			"-map",
			"0:a:0",
			"-t",
			String(durationSec),
			"-af",
			"aresample=48000:async=1:first_pts=0",
			"-c:a",
			"libopus",
			"-b:a",
			"48k",
			"-vbr",
			"on",
			"-compression_level",
			"5",
			"-ac",
			"1",
			"-ar",
			"48000",
			"-application",
			"audio",
			"-avoid_negative_ts",
			"make_zero",
			"-f",
			"ogg",
			outPath,
		);
		const { stderr } = await runFfmpeg(args);
		const oggBuffer = await fs.readFile(outPath);
		if (!oggBuffer || oggBuffer.length < 200) {
			throw new Error("Jalur audio kosong atau terlalu pendek.");
		}
		const realSeconds = parseFfmpegDuration(stderr);
		return { oggBuffer, realSeconds };
	} finally {
		await fs.unlink(inPath).catch(() => {});
		await fs.unlink(outPath).catch(() => {});
	}
}

async function buildAudioMessageFromBuffer(client, buffer, ext, fallbackSeconds = 0, startSec = 0, durationSec = MAX_DURATION) {
	const { oggBuffer, realSeconds } = await convertToOggOpus(buffer, ext, startSec, durationSec);

	const { audioMessage } = await prepareWAMessageMedia({ audio: oggBuffer, mimetype: "audio/ogg; codecs=opus", ptt: true }, { upload: client.waUploadToServer });

	const chosenSec = realSeconds > 0 ? realSeconds : fallbackSeconds > 0 ? fallbackSeconds : 5;
	const finalSeconds = Math.max(1, Math.min(durationSec, Math.round(chosenSec)));

	audioMessage.seconds = finalSeconds;
	audioMessage.ptt = true;
	audioMessage.mimetype = "audio/ogg; codecs=opus";
	if (!audioMessage.waveform || !audioMessage.waveform.length) {
		audioMessage.waveform = generateWaveform(oggBuffer);
	}

	return { audioMessage, realSeconds: finalSeconds };
}

async function sendCombinedAudioSticker(client, chat, stickerBuffer, isAnimated, audioMsg) {
	await ensurePatched();

	const prepared = await prepareWAMessageMedia({ sticker: stickerBuffer, isAnimated: Boolean(isAnimated) }, { upload: client.waUploadToServer });

	prepared.stickerMessage.isAnimated = Boolean(isAnimated);
	prepared.stickerMessage.audioMessage = audioMsg;

	const payload = {
		__proto__: prepared,
		audioStickerMessage: { message: prepared },
		messageContextInfo: { messageSecret: randomBytes(32) },
	};

	await client.relayMessage(chat, payload, {});
	return payload;
}

async function sendStAudioMessage(sock, jid, content = {}, options = {}) {
	const visualInput = content.sticker || content.image || content.webp || content.video;
	const audioInput = content.audio;
	if (!visualInput) throw new Error("sendStAudioMessage membutuhkan image, sticker, webp, atau video");
	if (!audioInput) throw new Error("sendStAudioMessage membutuhkan audio");

	const [rawVisual, rawAudio] = await Promise.all([resolveInputBuffer(visualInput), resolveInputBuffer(audioInput)]);
	const [visualDet, audioDet] = await Promise.all([fileTypeFromBuffer(rawVisual).catch(() => null), fileTypeFromBuffer(rawAudio).catch(() => null)]);

	const visualMime = content.visualMime || visualDet?.mime || "";
	const visualKind = content.video || /video/i.test(visualMime) ? "video" : /webp/i.test(visualMime) ? "webp" : "image";
	const audioExt = audioDet?.ext || (/ogg|opus/i.test(content.mimetype || "") ? "ogg" : "mp3");

	const packname = content.packname || options.packname || global.packname || global.botname || "Hitori Bot";
	const author = content.author || options.author || global.author || "Nazedev";

	const audioRes = await buildAudioMessageFromBuffer(sock, rawAudio, audioExt, content.seconds || 0);
	const stickerBuffer = await buildStickerWithExif(rawVisual, visualKind, packname, author, 0, visualKind === "video" ? audioRes.realSeconds || MAX_DURATION : MAX_DURATION);
	const isAnimated = typeof content.isAnimated === "boolean" ? content.isAnimated : visualKind === "video" || isWebpAnimated(stickerBuffer);

	return await sendCombinedAudioSticker(sock, jid, stickerBuffer, isAnimated, audioRes.audioMessage);
}

async function extractVideoGridSlices(videoBuffer, totalSeconds) {
	const tmpId = randomBytes(6).toString("hex");
	const tmpDir = getAudioStickerTempDir();
	const inPath = path.join(tmpDir, `grid_in_${tmpId}.mp4`);
	const rawDur = Math.min(MAX_DURATION, Math.max(1, Number(totalSeconds) || 12));
	const count = 4;
	const segStep = rawDur / count;
	const sliceDur = Math.min(MAX_DURATION, Math.max(1, Math.ceil(segStep)));

	try {
		await fs.writeFile(inPath, videoBuffer);
		const tasks = Array.from({ length: count }, async (_, i) => {
			const maxStart = Math.max(0, rawDur - 0.25);
			const start = Number(Math.min(maxStart, i * segStep).toFixed(2));
			const outImg = path.join(tmpDir, `grid_frame_${tmpId}_${i}.jpg`);
			try {
				await runFfmpeg(["-y", "-ss", String(start), "-i", inPath, "-frames:v", "1", "-vf", "scale=512:512:force_original_aspect_ratio=increase:flags=bicubic,crop=512:512,format=yuvj420p", "-strict", "unofficial", "-q:v", "4", outImg]);
				const imgBuf = await fs.readFile(outImg);
				return {
					index: i + 1,
					startSec: start,
					durationSec: sliceDur,
					imageBuffer: imgBuf,
				};
			} finally {
				await fs.unlink(outImg).catch(() => {});
			}
		});
		return await Promise.all(tasks);
	} finally {
		await fs.unlink(inPath).catch(() => {});
	}
}

async function sendNativeAlbumGrid(client, m, mediaItems, captionText = "") {
	const userJid = client.decodeJid ? client.decodeJid(client.user?.id) : client.user?.id;
	const imgCount = mediaItems.filter((x) => x.type === "image").length;
	const vidCount = mediaItems.filter((x) => x.type === "video").length;
	const mediaAlbumAssocType = proto.MessageAssociation?.AssociationType?.MEDIA_ALBUM ?? 1;

	const albumParent = generateWAMessageFromContent(
		m.chat,
		{
			albumMessage: {
				expectedImageCount: imgCount,
				expectedVideoCount: vidCount,
			},
			messageContextInfo: {
				messageSecret: randomBytes(32),
			},
		},
		{ userJid, ...(m?.message && m?.key ? { quoted: m } : {}) },
	);

	await client.relayMessage(m.chat, albumParent.message, {
		messageId: albumParent.key.id,
	});

	const parentMessageKey = {
		remoteJid: m.chat,
		fromMe: true,
		id: albumParent.key.id,
	};

	const preparedContents = await Promise.all(
		mediaItems.map((item, i) => {
			const payload = item.type === "video" ? { video: item.buffer, ...(i === 0 && captionText ? { caption: captionText } : {}) } : { image: item.buffer, ...(i === 0 && captionText ? { caption: captionText } : {}) };
			return generateWAMessageContent(payload, { upload: client.waUploadToServer });
		}),
	);

	const childIds = [];

	for (let i = 0; i < preparedContents.length; i++) {
		if (i > 0) {
			await new Promise((r) => setTimeout(r, 120));
		}
		const childMsg = generateWAMessageFromContent(
			m.chat,
			{
				...preparedContents[i],
				messageContextInfo: {
					messageSecret: randomBytes(32),
					messageAssociation: {
						associationType: mediaAlbumAssocType,
						parentMessageKey,
					},
				},
			},
			{ userJid },
		);

		await client.relayMessage(m.chat, childMsg.message, {
			messageId: childMsg.key.id,
		});

		childIds.push(childMsg.key.id);
	}

	return {
		parentKey: parentMessageKey,
		parentId: albumParent.key.id,
		childIds,
	};
}

async function renderLazyGridSlice(client, m, lazyGrid, targetChildId) {
	const idx = lazyGrid.childIds.indexOf(targetChildId);
	const targetSlices = idx >= 0 ? [lazyGrid.slices[idx]] : lazyGrid.slices;

	for (let i = 0; i < targetSlices.length; i++) {
		const slice = targetSlices[i];
		if (!slice) continue;
		if (i > 0) {
			await new Promise((r) => setTimeout(r, 350));
		}
		const [stBuf, audioRes] = await Promise.all([
			buildStickerWithExif(lazyGrid.videoBuffer, "video", `${lazyGrid.packname} #${slice.index}`, lazyGrid.author, slice.startSec, slice.durationSec),
			buildAudioMessageFromBuffer(client, lazyGrid.videoBuffer, "mp4", slice.durationSec, slice.startSec, slice.durationSec),
		]);

		await sendCombinedAudioSticker(client, m.chat, stBuf, true, audioRes.audioMessage);
	}
}

function startStickerSession({ m, client, send, stickerBuffer, stickerBatch = null, isAnimated, packname, author, usedPrefix, command }) {
	const key = getSessionKey(m);
	clearUserSession(key);

	const timer = setTimeout(() => {
		if (sessions.has(key)) {
			sessions.delete(key);
			if (client?.sendMessage) {
				client
					.sendMessage(
						m.chat,
						{
							text: `⏰ *SESI AUDIO STICKER BERAKHIR*\n\nWaktu tunggu ${SESSION_SECONDS} detik telah habis. Kirim ulang media jika ingin membuat Audio Sticker.`,
						},
						{ quoted: m },
					)
					.catch(() => {});
			}
		}
	}, SESSION_SECONDS * 1000);
	if (typeof timer.unref === "function") timer.unref();

	const count = stickerBatch?.length || 1;

	sessions.set(key, {
		stickerBuffer,
		stickerBatch,
		isAnimated,
		packname,
		author,
		expiresAt: Date.now() + SESSION_SECONDS * 1000,
		processing: false,
		timer,
	});

	return send(
		`*🔊 SESI AUDIO STICKER AKTIF*\n\n` +
			`*📋 Detail Sesi:*\n` +
			`- Pack : ${packname}\n` +
			`- Author : ${author}\n` +
			`- Jumlah Stiker : ${count} Media${count > 1 ? " (Album Grid)" : ""}\n` +
			`- Tipe : ${isAnimated ? "Animated 512px" : "Static 512px"}\n` +
			`- Durasi Audio Maks : ${MAX_DURATION} detik\n` +
			`- Batas Waktu : ${SESSION_SECONDS} detik\n\n` +
			`*📌 Langkah Selanjutnya:*\n` +
			`- Kirim audio MP3 / voice note / video langsung ke chat ini\n` +
			`- Atau reply audio / voice note / video dengan *${usedPrefix + command}*\n` +
			`- Ketik *${usedPrefix + command} batal* untuk membatalkan`,
	);
}

async function consumeSessionWithAudio(m, client, send, react, session, audioNode, audioInfo) {
	const key = getSessionKey(m);
	session.processing = true;
	await react("⏳");

	try {
		const audioBuf = await downloadBuffer(audioNode, audioInfo, client);
		if (!audioBuf || !audioBuf.length) throw new Error("Gagal mengunduh file audio/video.");

		const ext = audioInfo.kind === "video" ? "mp4" : /ogg|opus/i.test(audioInfo.mime) ? "ogg" : /mp4|m4a|aac/i.test(audioInfo.mime) ? "m4a" : "mp3";

		const { audioMessage } = await buildAudioMessageFromBuffer(client, audioBuf, ext, audioInfo.seconds);

		if (session.stickerBatch?.length) {
			for (let i = 0; i < session.stickerBatch.length; i++) {
				if (i > 0) await new Promise((r) => setTimeout(r, 350));
				const item = session.stickerBatch[i];
				await sendCombinedAudioSticker(client, m.chat, item.stickerBuffer, item.isAnimated, audioMessage);
			}
		} else {
			await sendCombinedAudioSticker(client, m.chat, session.stickerBuffer, session.isAnimated, audioMessage);
		}

		clearUserSession(key);
		await react("✅");
	} catch (err) {
		session.processing = false;
		console.error("[AUDIOSTICKER SESSION ERROR]", err);
		await react("❌");
		await send(`❌ Gagal menggabungkan suara ke stiker: ${err?.message || String(err)}`);
	}
}

async function handleAudioStickerCommand(sock, m, { text = "", prefix = ".", command = "saudio", packname: defaultPack, author: defaultAuthor } = {}) {
	const client = sock;
	const send = (t) => (typeof m.reply === "function" ? m.reply(t) : client.sendMessage(m.chat, { text: t }, { quoted: m }));
	const react = async (emoji) => {
		if (typeof m.react === "function") {
			await Promise.resolve(m.react(emoji)).catch(() => {});
		} else if (client?.sendMessage) {
			await client.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {});
		}
	};

	cleanupExpiredStores();

	const key = getSessionKey(m);
	const activeSession = sessions.get(key);
	const rawInput = String(text || "").trim();

	if (/^(batal|cancel|stop|reset)$/i.test(rawInput)) {
		if (!activeSession) return send("⚠️ Tidak ada sesi Audio Sticker yang sedang aktif.");
		clearUserSession(key);
		await react("✅");
		return send("✅ Sesi Audio Sticker berhasil dibatalkan.");
	}

	const wantGridMode = /(?:^|\s)(--?grid|--?album|grid|album)(?:\s|$)/i.test(rawInput);
	const cleanText = rawInput.replace(/(?:^|\s)(--?grid|--?album|grid|album)(?=\s|$)/gi, "").trim();

	const [customPack, customAuth] = cleanText.includes("|") ? cleanText.split("|").map((s) => s.trim()) : [cleanText, ""];

	const packname = customPack || defaultPack || global.packname || global.botname || "Hitori Bot";
	const author = customAuth || defaultAuthor || global.author || m.pushName || "Nazedev";

	const ownInfo = detectMediaInfo(m);
	const quoted = m.quoted;
	const quotedInfo = detectMediaInfo(quoted);
	const quotedAlbum = getQuotedAlbumEntry(quoted, client, m.chat);

	const hasOwnVisual = ownInfo.kind === "video" || ownInfo.kind === "image" || ownInfo.kind === "webp";
	const hasQuotedVisual = quotedInfo.kind === "video" || quotedInfo.kind === "image" || quotedInfo.kind === "webp";
	const hasOwnAudio = ownInfo.kind === "audio";
	const hasQuotedAudio = quotedInfo.kind === "audio";

	if (quotedAlbum?.lazyVideoGrid) {
		await react("⏳");
		try {
			const qId = quoted?.key?.id || quoted?.id || quoted?.stanzaId;
			await renderLazyGridSlice(client, m, quotedAlbum.lazyVideoGrid, qId);
			await react("✅");
			return;
		} catch (e) {
			await react("❌");
			return send(`❌ Gagal mengirim Audio Sticker dari Album Grid: ${e.message}`);
		}
	}

	if (activeSession && !activeSession.processing && (hasOwnAudio || hasQuotedAudio) && !hasOwnVisual && !quotedAlbum) {
		const targetAudioNode = hasOwnAudio ? m : quoted;
		const targetAudioInfo = hasOwnAudio ? ownInfo : quotedInfo;
		return await consumeSessionWithAudio(m, client, send, react, activeSession, targetAudioNode, targetAudioInfo);
	}

	if (quotedAlbum) {
		if (!quotedAlbum.items?.length) {
			await react("⚠️");
			return send("⚠️ *ITEM ALBUM BELUM TERDATA*\n\nKirim ulang album terlebih dahulu lalu reply lagi dengan perintah ini.");
		}

		await react("⏳");
		try {
			await ensurePatched();
			const readyStickers = [];
			const pendingVisuals = [];
			let sharedAlbumAudio = null;

			const audioItem = quotedAlbum.items.find((x) => x.info.kind === "audio");
			if (audioItem) {
				const aBuf = await downloadBuffer(audioItem.node, audioItem.info, client);
				if (aBuf?.length) {
					const ext = /ogg|opus/i.test(audioItem.info.mime) ? "ogg" : /mp4|m4a|aac/i.test(audioItem.info.mime) ? "m4a" : "mp3";
					sharedAlbumAudio = await buildAudioMessageFromBuffer(client, aBuf, ext, audioItem.info.seconds).catch(() => null);
				}
			}

			for (const item of quotedAlbum.items) {
				if (item.info.kind === "audio") continue;
				const buf = await downloadBuffer(item.node, item.info, client);
				if (!buf?.length) continue;

				if (item.info.kind === "video") {
					try {
						const audioRes = sharedAlbumAudio || (await buildAudioMessageFromBuffer(client, buf, "mp4", item.info.seconds));
						const stBuf = await buildStickerWithExif(buf, "video", packname, author, 0, audioRes.realSeconds);
						readyStickers.push({ stickerBuffer: stBuf, isAnimated: true, audioMsg: audioRes.audioMessage });
						continue;
					} catch {}
				}

				const stBuf = await buildStickerWithExif(buf, item.info.kind, packname, author);
				const isAnim = item.info.kind === "video" || isWebpAnimated(stBuf);

				if (sharedAlbumAudio) {
					readyStickers.push({ stickerBuffer: stBuf, isAnimated: isAnim, audioMsg: sharedAlbumAudio.audioMessage });
				} else {
					pendingVisuals.push({ stickerBuffer: stBuf, isAnimated: isAnim });
				}
			}

			for (let i = 0; i < readyStickers.length; i++) {
				if (i > 0) await new Promise((r) => setTimeout(r, 350));
				const r = readyStickers[i];
				await sendCombinedAudioSticker(client, m.chat, r.stickerBuffer, r.isAnimated, r.audioMsg);
			}

			if (pendingVisuals.length) {
				await react("⏳");
				return await startStickerSession({
					m,
					client,
					send,
					stickerBuffer: pendingVisuals[0].stickerBuffer,
					stickerBatch: pendingVisuals,
					isAnimated: pendingVisuals.some((x) => x.isAnimated),
					packname,
					author,
					usedPrefix: prefix,
					command,
				});
			}

			if (readyStickers.length) {
				await react("✅");
				return;
			}

			await react("❌");
			return send("⚠️ Tidak ada media valid yang bisa diproses dari Native Album Grid tersebut.");
		} catch (err) {
			console.error("[AUDIOSTICKER ALBUM REPLY ERROR]", err);
			await react("❌");
			return send(`❌ Gagal memproses Native Album Grid: ${err.message}`);
		}
	}

	if (!hasOwnVisual && !hasQuotedVisual && !hasOwnAudio && !hasQuotedAudio) {
		if (activeSession) {
			const remSec = Math.max(1, Math.ceil((activeSession.expiresAt - Date.now()) / 1000));
			return send(`⏳ *SESI MASIH AKTIF (${remSec} detik)*\n\nKirim audio / voice note langsung atau reply audio dengan *${prefix + command}*.\nKetik *${prefix + command} batal* untuk membatalkan sesi.`);
		}

		return send(
			`*🔊 AUDIO STICKER*\n\n` +
				`Buat stiker bersuara dari foto, stiker, video, atau album.\n\n` +
				`*📸 Versi Foto / Stiker / Album:*\n` +
				`- Kirim/reply foto, stiker, atau album dengan *${prefix + command}*\n` +
				`- Sesi aktif ${SESSION_SECONDS} detik untuk kirim/reply audio atau VN\n` +
				`- Atau reply audio/VN sambil kirim foto caption *${prefix + command}*\n\n` +
				`*🎬 Versi Video (maks ${MAX_DURATION} detik):*\n` +
				`- Kirim/reply video bersuara dengan *${prefix + command}*\n` +
				`- Mode Album Grid : *${prefix + command} grid*\n` +
				`- Custom Watermark : *${prefix + command} PackName|Author*\n` +
				`- Batalkan Sesi : *${prefix + command} batal*`,
		);
	}

	if (!hasOwnVisual && !hasQuotedVisual && (hasOwnAudio || hasQuotedAudio)) {
		return send(`⚠️ *MEDIA BELUM DIPILIH*\n\nKirim atau reply foto / stiker / video / album terlebih dahulu dengan *${prefix + command}*, lalu kirim atau reply audio ini.`);
	}

	await react("⏳");

	try {
		await ensurePatched();

		const visualNode = hasOwnVisual ? m : quoted;
		const visualInfo = hasOwnVisual ? ownInfo : quotedInfo;
		const isVideo = visualInfo.kind === "video";
		const videoSeconds = visualInfo.seconds || 0;

		if (isVideo && videoSeconds > MAX_DURATION) {
			await react("❌");
			return send(`⚠️ Durasi video maksimal *${MAX_DURATION} detik* untuk dijadikan Audio Sticker.`);
		}

		const visualData = await downloadBuffer(visualNode, visualInfo, client);
		if (!visualData || !visualData.length) {
			throw new Error("Gagal mengunduh media foto/video.");
		}

		if (isVideo && wantGridMode) {
			const audioRes = await buildAudioMessageFromBuffer(client, visualData, "mp4", videoSeconds).catch(() => null);
			const actualDur = audioRes?.realSeconds || videoSeconds || 12;

			const [slices, fullSticker] = await Promise.all([extractVideoGridSlices(visualData, actualDur), buildStickerWithExif(visualData, "video", packname, author, 0, actualDur)]);

			if (slices.length >= 2) {
				const gridCaption = `*🖼️ ALBUM GRID — AUDIO STICKER*\n\nReply salah satu gambar di album ini untuk mengambil Audio Sticker per-scene.`;

				const sentAlbum = await sendNativeAlbumGrid(
					client,
					m,
					slices.map((s) => ({ type: "image", buffer: s.imageBuffer })),
					gridCaption,
				);

				const albumRecord = {
					parentId: sentAlbum.parentId,
					isNativeAlbum: true,
					items: [],
					lazyVideoGrid: {
						videoBuffer: visualData,
						slices,
						childIds: sentAlbum.childIds,
						packname,
						author,
					},
					expiresAt: Date.now() + ALBUM_TTL,
				};
				albumStore.set(sentAlbum.parentId, albumRecord);
				for (const cid of sentAlbum.childIds) {
					albumStore.set(cid, albumRecord);
				}

				if (audioRes?.audioMessage) {
					await sendCombinedAudioSticker(client, m.chat, fullSticker, true, audioRes.audioMessage);
				}
				await react("✅");
				return;
			}
		}

		if (hasOwnVisual && hasQuotedAudio) {
			const audioBuf = await downloadBuffer(quoted, quotedInfo, client);
			if (!audioBuf || !audioBuf.length) throw new Error("Gagal mengunduh audio yang di-reply.");
			const ext = /ogg|opus/i.test(quotedInfo.mime) ? "ogg" : /mp4|m4a|aac/i.test(quotedInfo.mime) ? "m4a" : "mp3";

			const audioRes = await buildAudioMessageFromBuffer(client, audioBuf, ext, quotedInfo.seconds);
			const stickerBuffer = await buildStickerWithExif(visualData, visualInfo.kind, packname, author, 0, videoSeconds || audioRes.realSeconds || MAX_DURATION);
			const isAnimated = isVideo || isWebpAnimated(stickerBuffer);

			await sendCombinedAudioSticker(client, m.chat, stickerBuffer, isAnimated, audioRes.audioMessage);
			clearUserSession(key);
			await react("✅");
			return;
		}

		if (isVideo) {
			const audioRes = await buildAudioMessageFromBuffer(client, visualData, "mp4", videoSeconds).catch(() => null);
			const actualDur = audioRes?.realSeconds || videoSeconds || 10;
			const stickerBuffer = await buildStickerWithExif(visualData, "video", packname, author, 0, actualDur);

			if (audioRes?.audioMessage) {
				await sendCombinedAudioSticker(client, m.chat, stickerBuffer, true, audioRes.audioMessage);
				clearUserSession(key);
				await react("✅");
				return;
			}

			await react("⏳");
			return await startStickerSession({
				m,
				client,
				send,
				stickerBuffer,
				isAnimated: true,
				packname,
				author,
				usedPrefix: prefix,
				command,
			});
		}

		const stickerBuffer = await buildStickerWithExif(visualData, visualInfo.kind, packname, author);
		const isAnimated = isWebpAnimated(stickerBuffer);

		return await startStickerSession({
			m,
			client,
			send,
			stickerBuffer,
			isAnimated,
			packname,
			author,
			usedPrefix: prefix,
			command,
		});
	} catch (e) {
		console.error("[AUDIOSTICKER ERROR]", e);
		await react("❌");
		await send(`❌ Gagal memproses media: ${e?.message || String(e)}`);
	}
}

async function handleAudioStickerBefore(sock, m) {
	if (!m) return false;
	try {
		trackIncomingAlbumMedia(m);
	} catch {}

	if (m.fromMe || m.key?.fromMe) return false;

	const client = sock;
	const send = (t) => (typeof m.reply === "function" ? m.reply(t) : client.sendMessage(m.chat, { text: t }, { quoted: m }));
	const react = async (emoji) => {
		if (typeof m.react === "function") {
			await Promise.resolve(m.react(emoji)).catch(() => {});
		} else if (client?.sendMessage) {
			await client.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {});
		}
	};

	const bodyText = String(m.text || m.body || "").trim();
	const isCommandCall = /^[./!#]?(audiosticker|audiostiker|stikeraudio|stickeraudio|figurinhasom|saudio)\b/i.test(bodyText);
	if (isCommandCall) return false;

	const quoted = m.quoted;
	const quotedAlbum = getQuotedAlbumEntry(quoted, client, m.chat);
	if (quotedAlbum?.lazyVideoGrid && !bodyText) {
		await react("⏳");
		try {
			const qId = quoted?.key?.id || quoted?.id || quoted?.stanzaId;
			await renderLazyGridSlice(client, m, quotedAlbum.lazyVideoGrid, qId);
			await react("✅");
			return true;
		} catch {
			await react("❌");
		}
	}

	const key = getSessionKey(m);
	const session = sessions.get(key);
	if (!session || session.processing) return false;

	if (Date.now() > session.expiresAt) {
		clearUserSession(key);
		return false;
	}

	const ownInfo = detectMediaInfo(m);
	const quotedInfo = detectMediaInfo(quoted);

	const isDirectAudio = ownInfo.kind === "audio" || (ownInfo.kind === "video" && !bodyText);
	const isReplyToAudio = !bodyText && (quotedInfo.kind === "audio" || quotedInfo.kind === "video");

	if (!isDirectAudio && !isReplyToAudio) return false;

	const targetNode = isDirectAudio ? m : quoted;
	const targetInfo = isDirectAudio ? ownInfo : quotedInfo;

	await consumeSessionWithAudio(m, client, send, react, session, targetNode, targetInfo);
	return true;
}

export { patchProtoInstance, ensurePatched, sendCombinedAudioSticker, sendStAudioMessage, handleAudioStickerCommand, handleAudioStickerBefore };
