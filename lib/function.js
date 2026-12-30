import fs from "fs";
import path from "path";
import chalk from "chalk";
import crypto from "crypto";
import { Agent } from "undici";
import { Readable } from "stream";
import { fileURLToPath } from "url";
import { fileTypeFromBuffer } from "file-type";
import { exec, execSync } from "child_process";
import { Naze, ApiError } from "naze-api";
import { proto, extractMessageContent, downloadContentFromMessage } from "baileys";

// [CONST]
const __fnDir = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = process.cwd();
const MENU_MEDIA_DIR = path.join(path.resolve(__fnDir, ".."), "src", "media");
const THUMB_JPEG = path.join(MENU_MEDIA_DIR, "hitori.jpeg");
const THUMB_JPG = path.join(MENU_MEDIA_DIR, "hitori.jpg");
const MENU_ALLOWED_MIMES = new Set(["image/jpeg", "image/png", "image/bmp", "image/tiff", "image/gif"]);
const MENU_MAX_BYTES = 10 * 1024 * 1024;
const MENU_MIN_DIM = 32;
const MENU_MAX_DIM = 8192;

const SERVER_ZIP = "https://github.com/nazedev/hitori/archive/refs/heads/master.zip";
const VERSION_URL = "https://raw.githubusercontent.com/nazedev/hitori/master/package.json";
const WHITELIST = ["node_modules", "database", "nazedev", ".env", "settings.js"];

const URL_REGEX = /https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&/=]*)/gi;
const URL_IGNORE_PATTERNS = [/tiktoklite/i, /play\.google\.com/i, /apps\.apple\.com/i, /itunes\.apple\.com/i, /support\.google\.com/i, /help\.instagram\.com/i, /whatsapp\.com\/dl/i, /shopee\.co\.id\/universal-link/i];

const VIEW_ONCE_WRAPPERS = ["viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"];
const CONTAINER_WRAPPERS = ["ephemeralMessage", "documentWithCaptionMessage", "editedMessage", "groupStatusMessage", "groupStatusMessageV2", ...VIEW_ONCE_WRAPPERS];
const VIEW_ONCE_MEDIA_TYPES = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"];

// [NET]
const unsafeAgent = new Agent({ connect: { rejectUnauthorized: false } });
const customDispatcher = unsafeAgent;

const getBuffer = async (url, options = {}) => {
	let bufferData = null;
	let fetchResponse = null;
	try {
		fetchResponse = await fetch(url, { headers: options.headers || {}, dispatcher: unsafeAgent, ...options });
		bufferData = Buffer.from(await fetchResponse.arrayBuffer());
		return bufferData;
	} catch (err) {
		return err;
	} finally {
		bufferData = null;
		fetchResponse = null;
	}
};

const getStream = async (url, options = {}) => {
	try {
		const fetchResponse = await fetch(url, { headers: options.headers || {}, dispatcher: unsafeAgent, ...options });
		if (!fetchResponse.body) throw new Error("Response body is empty");
		return {
			stream: Readable.fromWeb(fetchResponse.body),
			type: fetchResponse.headers.get("content-type"),
		};
	} catch (err) {
		return { stream: null, type: null, err };
	}
};

const fetchJson = async (url, options = {}) => {
	try {
		const res = await fetch(url, { headers: options.headers || {}, dispatcher: unsafeAgent, ...options });
		return await res.json();
	} catch (e) {
		return e;
	}
};

const getSizeMedia = async (source) => {
	if (typeof source === "string" && /http/i.test(source)) {
		const res = await fetch(source, { method: "HEAD", dispatcher: unsafeAgent, signal: AbortSignal.timeout(10000) });
		const length = parseInt(res.headers.get("content-length"), 10);
		if (!isNaN(length)) return bytesToSize(length, 3);
		throw new Error("Content-Length tidak tersedia");
	}
	if (Buffer.isBuffer(source)) {
		const length = Buffer.byteLength(source);
		if (!isNaN(length)) return bytesToSize(length, 3);
	}
	throw 0;
};

async function UguuSe(input, ext = "bin") {
	const safeExt =
		String(ext || "bin")
			.split(";")[0]
			.replace(/[^a-zA-Z0-9]/g, "") || "bin";
	const isHttpInput = typeof input === "string" && /^https?:\/\//i.test(input.trim());
	const mediaInput = isHttpInput ? input.trim() : typeof input === "string" ? await Naze.fromFile(input) : Naze.file(input, `data.${safeExt}`);
	try {
		const client = getNazeClient();
		if (client.apiKey) {
			const uploaded = await client.uploadMedia("uguuse", mediaInput);
			const url = uploaded?.result?.url || uploaded?.data?.url || (typeof uploaded?.result === "string" ? uploaded.result : "");
			if (url) return { url };
		}
	} catch {}
	if (isHttpInput) throw new Error("Upload gagal");
	const form = new FormData();
	form.append("files[]", new Blob([mediaInput.data], { type: mediaInput.contentType }), mediaInput.filename);
	const res = await fetch("https://uguu.se/upload.php", { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
	if (!res.ok) throw new Error(`Uguu upload failed: HTTP ${res.status}`);
	const data = await res.json();
	if (!data?.files?.[0]?.url) throw new Error("Uguu upload returned no URL");
	return data.files[0];
}

// [TIME]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getUptime = () => {
	const boot = Number(process.env.BOT_START_TIME);
	return Number.isFinite(boot) && boot > 0 ? Math.max(0, (Date.now() - boot) / 1000) : process.uptime();
};

const runtime = (seconds) => {
	seconds = Number(seconds);
	const d = Math.floor(seconds / (3600 * 24));
	const h = Math.floor((seconds % (3600 * 24)) / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = Math.floor(seconds % 60);
	const dDisplay = d > 0 ? d + (d == 1 ? " day, " : " days, ") : "";
	const hDisplay = h > 0 ? h + (h == 1 ? " hour, " : " hours, ") : "";
	const mDisplay = m > 0 ? m + (m == 1 ? " minute, " : " minutes, ") : "";
	const sDisplay = s > 0 ? s + (s == 1 ? " second" : " seconds") : "";
	return dDisplay + hDisplay + mDisplay + sDisplay;
};

const clockString = (ms) => {
	const h = isNaN(ms) ? "--" : Math.floor(ms / 3600000);
	const m = isNaN(ms) ? "--" : Math.floor(ms / 60000) % 60;
	const s = isNaN(ms) ? "--" : Math.floor(ms / 1000) % 60;
	return [h, m, s].map((v) => v.toString().padStart(2, 0)).join(":");
};

const _tzValidCache = new Map();
const resolveTimeZone = (timezone, fallback = "Asia/Jakarta") => {
	if (typeof timezone === "string" && timezone.trim()) {
		const tz = timezone.trim();
		if (_tzValidCache.has(tz)) return _tzValidCache.get(tz);
		if (_tzValidCache.size >= 100) _tzValidCache.delete(_tzValidCache.keys().next().value);
		try {
			Intl.DateTimeFormat(undefined, { timeZone: tz });
			_tzValidCache.set(tz, tz);
			return tz;
		} catch {
			_tzValidCache.set(tz, fallback);
			return fallback;
		}
	}
	return fallback;
};

const _localeValidCache = new Map();
const resolveLocale = (locale, fallback = "en") => {
	if (typeof locale === "string" && locale.trim()) {
		const loc = locale.trim();
		if (_localeValidCache.has(loc)) return _localeValidCache.get(loc);
		if (_localeValidCache.size >= 100) _localeValidCache.delete(_localeValidCache.keys().next().value);
		try {
			Intl.DateTimeFormat(loc);
			_localeValidCache.set(loc, loc);
			return loc;
		} catch {
			_localeValidCache.set(loc, fallback);
			return fallback;
		}
	}
	return fallback;
};

const formatDate = (n, locale = "id") => {
	const d = new Date(n);
	return d.toLocaleDateString(resolveLocale(locale, "id"), {
		weekday: "long",
		day: "numeric",
		month: "long",
		year: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
	});
};

let _timeCacheSec = 0;
let _timeCacheKey = "";
let _timeCacheVal = null;

const getCachedTimeInfo = (locale, timezone) => {
	const safeLocale = resolveLocale(locale, "en");
	const safeTimezone = resolveTimeZone(timezone, "Asia/Jakarta");
	const nowSec = Math.floor(Date.now() / 1000);
	const key = `${safeLocale}|${safeTimezone}`;
	if (_timeCacheVal && _timeCacheSec === nowSec && _timeCacheKey === key) {
		return _timeCacheVal;
	}
	const nowDt = new Date(nowSec * 1000);
	const tzOpt = { timeZone: safeTimezone };
	const locale_day = nowDt.toLocaleDateString(safeLocale, { ...tzOpt, weekday: "long" });
	const date = nowDt.toLocaleDateString("en-GB", tzOpt);
	const date_time = nowDt.toLocaleTimeString("en-GB", { ...tzOpt, hour12: false });
	const ucapanWaktu = date_time < "05:00:00" ? "Selamat Pagi 🌉" : date_time < "11:00:00" ? "Selamat Pagi 🌄" : date_time < "15:00:00" ? "Selamat Siang 🏙" : date_time < "18:00:00" ? "Selamat Sore 🌅" : date_time < "19:00:00" ? "Selamat Sore 🌃" : "Selamat Malam 🌌";
	_timeCacheSec = nowSec;
	_timeCacheKey = key;
	_timeCacheVal = { locale_day, date, date_time, ucapanWaktu };
	return _timeCacheVal;
};

// [TEXT]
const getRandom = (ext) => `${Math.floor(Math.random() * 10000)}${ext}`;

function pickRandom(list) {
	return list[Math.floor(list.length * Math.random())];
}

const bytesToSize = (bytes, decimals = 2, byteUnit = "Bytes") => {
	if (bytes === 0) return `0 ${byteUnit}`;
	const k = 1024;
	const dm = decimals < 0 ? 0 : decimals;
	const sizes = [byteUnit, "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
};

const formatp = (bytes) => bytesToSize(bytes, 2, "B");

const normalize = (s) => s.replace(/\s+/g, "").split("").sort().join("");

const encodeToLetters = (str) => {
	let result = "";
	for (let i = 0; i < str.length; i++) {
		const char = str[i];
		if (/[a-zA-Z]/.test(char)) {
			result += char;
		} else if (char !== " ") {
			result += String.fromCharCode(97 + (str.charCodeAt(i) % 26));
		}
	}
	return result || "user";
};

const parseMention = (text = "") => [...text.matchAll(/@([0-9]{5,16}|0)/g)].map((v) => v[1] + "@s.whatsapp.net");

const isUrl = (url) => {
	if (!url) return null;
	if (Array.isArray(url)) url = url.join(" ");
	if (typeof url !== "string") url = String(url);
	const matches = url.match(URL_REGEX);
	if (!matches || matches.length === 0) return null;
	const cleaned = matches.map((u) => u.replace(/[.,;?!)]+$/, ""));
	const validUrls = cleaned.filter((u) => !URL_IGNORE_PATTERNS.some((pattern) => pattern.test(u)));
	return validUrls.length > 0 ? validUrls : cleaned;
};

const extractUrl = (text, priorityDomain) => {
	const listToSearch = isUrl(text);
	if (!listToSearch || listToSearch.length === 0) return null;
	if (priorityDomain) {
		const prioritized = listToSearch.find((u) => u.toLowerCase().includes(String(priorityDomain).toLowerCase()));
		if (prioritized) return prioritized;
	}
	return listToSearch[0];
};

function levenshtein(a, b) {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
	for (let i = 0; i <= m; i++) dp[i][0] = i;
	for (let j = 0; j <= n; j++) dp[0][j] = j;
	for (let i = 1; i <= m; i++) {
		for (let j = 1; j <= n; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
		}
	}
	return dp[m][n];
}

function similarity(a, b) {
	const maxLen = Math.max(a.length, b.length);
	if (maxLen === 0) return 1;
	return (maxLen - levenshtein(a, b)) / maxLen;
}

function fixBytes(obj) {
	if (obj instanceof Uint8Array || Buffer.isBuffer(obj)) return obj;
	if (typeof obj !== "object" || obj === null) return obj;
	return Uint8Array.from(Object.values(obj));
}

// [IMAGE]
let _jimpCtor = null;
async function loadJimp() {
	if (!_jimpCtor) {
		const mod = await import("jimp");
		_jimpCtor = mod.Jimp || mod.default;
	}
	return _jimpCtor;
}

const reSizeCache = new Map();
const reSize = async (buffer, width, height) => {
	let key = null;
	if (Buffer.isBuffer(buffer)) {
		key = crypto.createHash("md5").update(buffer).digest("hex") + `_${width}x${height}`;
		if (reSizeCache.has(key)) return reSizeCache.get(key);
	} else if (typeof buffer === "string") {
		key = buffer + `_${width}x${height}`;
		if (reSizeCache.has(key)) return reSizeCache.get(key);
	}
	const Jimp = await loadJimp();
	const jimp = await Jimp.read(buffer);
	const w = jimp.width;
	const h = jimp.height;
	const min = Math.min(w, h);
	const x = (w - min) / 2;
	const y = (h - min) / 2;
	const res = await jimp.crop({ x, y, w: min, h: min }).resize({ w: width, h: height }).getBuffer("image/jpeg");
	if (key) {
		if (reSizeCache.size >= 50) reSizeCache.delete(reSizeCache.keys().next().value);
		reSizeCache.set(key, res);
	}
	return res;
};

const generateProfilePicture = async (buffer, size) => {
	const Jimp = await loadJimp();
	const jimp = await Jimp.read(buffer);
	const w = jimp.width;
	const h = jimp.height;
	let cropped;
	if (size) {
		const min = Math.min(w, h);
		const x = (w - min) / 2;
		const y = (h - min) / 2;
		cropped = jimp.crop({ x, y, w: min, h: min }).resize({ w: size, h: size });
	} else {
		cropped = jimp.crop({ x: 0, y: 0, w, h });
	}
	return {
		img: await cropped.scaleToFit({ w: 720, h: 720 }).getBuffer("image/jpeg"),
		preview: await cropped.scaleToFit({ w: 720, h: 720 }).getBuffer("image/jpeg"),
	};
};

function isValidJpegBuffer(buf) {
	return Buffer.isBuffer(buf) && buf.length >= 64 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
}

async function validateMenuThumbnail(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
		return { ok: false, error: "File gambar kosong atau terlalu kecil (corrupt)." };
	}
	if (buffer.length > MENU_MAX_BYTES) {
		return { ok: false, error: "Ukuran gambar terlalu besar (maksimal 10 MB)." };
	}

	const detected = await fileTypeFromBuffer(buffer).catch(() => null);
	if (!detected || !detected.mime) {
		return { ok: false, error: "Tipe media tidak dikenali atau file corrupt." };
	}
	if (!MENU_ALLOWED_MIMES.has(detected.mime)) {
		return { ok: false, error: `Tipe media tidak didukung (${detected.mime}). Kirim gambar JPEG, PNG, BMP, TIFF, atau GIF.` };
	}

	try {
		const Jimp = await loadJimp();
		const image = await Jimp.read(buffer);
		const width = image.width || image.bitmap?.width || 0;
		const height = image.height || image.bitmap?.height || 0;
		if (!image.bitmap?.data?.length || width < MENU_MIN_DIM || height < MENU_MIN_DIM || width > MENU_MAX_DIM || height > MENU_MAX_DIM) {
			return { ok: false, error: `Dimensi gambar tidak valid (${width}x${height}). Minimal ${MENU_MIN_DIM}px dan maksimal ${MENU_MAX_DIM}px.` };
		}

		const jpegBuffer = await image.getBuffer("image/jpeg", { quality: 90 });
		if (!isValidJpegBuffer(jpegBuffer)) {
			return { ok: false, error: "Gagal memvalidasi hasil konversi gambar JPEG (corrupt)." };
		}

		return {
			ok: true,
			buffer: jpegBuffer,
			mime: detected.mime,
			width,
			height,
			size: jpegBuffer.length,
		};
	} catch {
		return { ok: false, error: "Gambar rusak (corrupt) atau tidak bisa didekode." };
	}
}

function writeAtomic(targetPath, data) {
	const tmpPath = `${targetPath}.${Date.now()}.tmp`;
	try {
		fs.writeFileSync(tmpPath, data);
		fs.renameSync(tmpPath, targetPath);
	} catch (err) {
		try {
			if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
		} catch {}
		throw err;
	}
}

async function saveMenuThumbnail(buffer) {
	const check = await validateMenuThumbnail(buffer);
	if (!check.ok) return check;

	fs.mkdirSync(MENU_MEDIA_DIR, { recursive: true });
	writeAtomic(THUMB_JPEG, check.buffer);
	writeAtomic(THUMB_JPG, check.buffer);

	if (global.fake) {
		global.fake.thumbnail = check.buffer;
		global.fake.thumbnail2 = check.buffer;
	}
	if ("menuImage" in global) {
		delete global.menuImage;
	}

	return {
		...check,
		paths: [THUMB_JPEG, THUMB_JPG],
	};
}

// [APIKEY]
let _nazeClient = null;
let _nazeClientSig = "";

function isValidNazeKey(key) {
	return typeof key === "string" && /^nz[-_]/.test(key.trim());
}

function getNazeClient(customApiKey, customBaseUrl) {
	const baseUrl = String(customBaseUrl || global.APIs?.naze || "https://naze.dev/api/v1").replace(/\/+$/, "");
	const rawKey = customApiKey !== undefined ? customApiKey : global.APIKeys?.[global.APIs?.naze] || global.APIKeys?.[baseUrl] || process.env.NAZE_API_KEY || "";
	const apiKey = isValidNazeKey(rawKey) ? String(rawKey).trim() : "";
	if (customApiKey !== undefined || customBaseUrl !== undefined) {
		return new Naze({ apiKey: apiKey || undefined, baseUrl });
	}
	const sig = `${baseUrl}|${apiKey}`;
	if (!_nazeClient || _nazeClientSig !== sig) {
		_nazeClient = new Naze({ apiKey: apiKey || undefined, baseUrl });
		_nazeClientSig = sig;
		global.naze = _nazeClient;
	}
	return _nazeClient;
}

async function verifyNazeApiKey(apikey, baseUrl = global.APIs?.naze || "https://naze.dev/api/v1") {
	const cleanKey = String(apikey || "").trim();
	if (!isValidNazeKey(cleanKey)) {
		return { valid: false, networkError: false, message: "Invalid API key format (must start with nz- or nz_)." };
	}
	try {
		const client = new Naze({ apiKey: cleanKey, baseUrl, timeout: 8000 });
		const json = await client.auth.verifyApiKey({ xApiKey: cleanKey });
		const isValid = Boolean(json?.valid ?? json?.result?.valid);
		if (isValid) {
			return { valid: true, networkError: false, data: json?.data || json?.result?.data || null, message: json?.message || "API key is valid." };
		}
		return { valid: false, networkError: false, status: json?.code || 401, message: json?.message || "Verification failed." };
	} catch (err) {
		if (err instanceof ApiError && !err.isUpstreamError && err.status < 500) {
			return { valid: false, networkError: false, status: err.status, message: err.message || `Verification failed (HTTP ${err.status})` };
		}
		return { valid: false, networkError: true, status: err?.status, message: err?.message || "Network error" };
	}
}

// [MESSAGE]
const compressMessage = (msg) => {
	if (!msg) return msg;
	if (typeof msg === "string") return msg;
	try {
		if (msg.metadata?.ephemeralDuration && !msg.ephemeralDuration) {
			msg.ephemeralDuration = msg.metadata.ephemeralDuration;
		}
		const cleanObj = proto.WebMessageInfo.toObject(proto.WebMessageInfo.fromObject(msg), {
			defaults: false,
			arrays: true,
			objects: true,
			empty: false,
		});
		const protoMsg = proto.WebMessageInfo.fromObject(cleanObj);
		const buffer = proto.WebMessageInfo.encode(protoMsg).finish();
		return Buffer.from(buffer).toString("base64");
	} catch {
		return msg;
	}
};

const decompressMessage = (msg) => {
	if (!msg) return null;
	if (typeof msg === "object") return msg;
	if (typeof msg === "string") {
		try {
			const buffer = Buffer.from(msg, "base64");
			const decoded = proto.WebMessageInfo.decode(buffer);
			if (decoded.ephemeralDuration && !decoded.metadata) {
				decoded.metadata = { ephemeralDuration: decoded.ephemeralDuration };
			}
			return decoded;
		} catch {
			return null;
		}
	}
	return null;
};

global.compressMessage = compressMessage;
global.decompressMessage = decompressMessage;

function unwrapViewOnce(message) {
	let content = message;
	const wrappers = [];
	for (let depth = 0; content && typeof content === "object" && depth < 8; depth++) {
		const key = Object.keys(content).find((k) => CONTAINER_WRAPPERS.includes(k));
		if (!key) break;
		if (VIEW_ONCE_WRAPPERS.includes(key)) wrappers.push(key);
		content = content[key]?.message;
	}
	return { content, wrappers };
}

function pickViewOnceType(content) {
	if (!content || typeof content !== "object") return null;
	if (typeof content.conversation === "string") return "conversation";
	return Object.keys(content).find((k) => k.endsWith("Message") && k !== "senderKeyDistributionMessage" && k !== "messageContextInfo") || null;
}

function extractViewOnceTarget(source) {
	const { content: unwrapped, wrappers } = unwrapViewOnce(source);
	const content = extractMessageContent(unwrapped) || unwrapped;
	const type = pickViewOnceType(content);
	const msgBody = type && type !== "conversation" ? content?.[type] : content?.conversation;
	const isViewOnce = wrappers.length > 0 || msgBody?.viewOnce === true;
	return { content, wrappers, type, msgBody, isViewOnce };
}

function hasViewOnceMediaPayload(body) {
	if (!body || typeof body !== "object") return false;
	const keyBytes = fixBytes(body.mediaKey);
	if (!keyBytes || !keyBytes.length) return false;
	const hasDirectPath = typeof body.directPath === "string" && body.directPath.startsWith("/") && !body.directPath.startsWith("//");
	const hasUrl = typeof body.url === "string" && /^https:\/\//i.test(body.url);
	return hasDirectPath || hasUrl;
}

async function downloadViewOnceMedia(body, mediaType) {
	const fixedBody =
		body && typeof body === "object"
			? {
					...body,
					...(body.mediaKey ? { mediaKey: fixBytes(body.mediaKey) } : {}),
					...(body.fileSha256 ? { fileSha256: fixBytes(body.fileSha256) } : {}),
					...(body.fileEncSha256 ? { fileEncSha256: fixBytes(body.fileEncSha256) } : {}),
				}
			: body;
	if (!hasViewOnceMediaPayload(fixedBody)) return null;
	const stream = await downloadContentFromMessage(fixedBody, mediaType);
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function readViewOnce(sock, m, { prefix = "", command = "rvo" } = {}) {
	const rawQuoted = m.quoted?.rawMessage || m.msg?.contextInfo?.quotedMessage || m.quoted?.message || null;
	const raw = rawQuoted || m.message;
	if (!raw) return m.reply(`Reply pesan view-once, atau kirim perintah ini pada pesan view-once.\nExample: ${prefix + command}`);

	let parsed = extractViewOnceTarget(raw);
	let triedStore = false;
	let fullQuoted = null;
	if (!parsed.isViewOnce && typeof m.quoted?.getQuotedObj === "function") {
		triedStore = true;
		fullQuoted = await m.quoted.getQuotedObj().catch(() => null);
		if (fullQuoted?.message) {
			const fromStore = extractViewOnceTarget(fullQuoted.message);
			if (fromStore.isViewOnce) parsed = fromStore;
		} else if (fullQuoted?.key?.isViewOnce) {
			return m.reply('❌ Media view-once tidak dikirim oleh server WhatsApp ke sesi Web.\nUntuk membuka view-once, aktifkan mode *Android Companion* (global.browser = "android" atau flag --android, lalu login ulang via QR pada akun WA personal).');
		}
	}

	if (!parsed.type) return m.reply("Struktur pesan tidak dikenali, tidak bisa diproses.");
	if (!parsed.isViewOnce) return m.reply(`Itu bukan pesan view-once. Reply pesan sekali lihat (foto/video/audio/teks).\nExample: ${prefix + command}`);

	const { content, wrappers, type } = parsed;
	let msgBody = parsed.msgBody;
	const textContent = type === "conversation" ? (typeof msgBody === "string" ? msgBody : "") : msgBody?.text || msgBody?.caption || "";

	if (type === "conversation" || type === "extendedTextMessage") {
		if (!textContent) return m.reply("Pesan view-once teks ini kosong.");
		return await sock.sendMessage(m.chat, { text: `*View-Once (${wrappers[0] || "viewOnce"})*\n\n${textContent}` }, { quoted: m });
	}

	if (VIEW_ONCE_MEDIA_TYPES.includes(type)) {
		let buffer = null;
		const mediaKeyType = type.replace("Message", "");
		try {
			buffer = await downloadViewOnceMedia(msgBody, mediaKeyType);
		} catch {}

		if ((!buffer || !buffer.length) && !triedStore && typeof m.quoted?.getQuotedObj === "function") {
			triedStore = true;
			fullQuoted = await m.quoted.getQuotedObj().catch(() => null);
			if (fullQuoted?.message) {
				const fromStore = extractViewOnceTarget(fullQuoted.message);
				if (fromStore.msgBody && fromStore.type === type) {
					msgBody = fromStore.msgBody;
					try {
						buffer = await downloadViewOnceMedia(msgBody, mediaKeyType);
					} catch {}
				}
			}
		}

		if ((!buffer || !buffer.length) && hasViewOnceMediaPayload(msgBody) && typeof sock.updateMediaMessage === "function") {
			const candidate = fullQuoted?.key && fullQuoted?.message ? fullQuoted : m.quoted?.key ? { key: m.quoted.key, message: rawQuoted } : null;
			if (candidate) {
				try {
					const updated = await sock.updateMediaMessage(candidate);
					const refreshed = extractViewOnceTarget(updated?.message || candidate.message);
					if (refreshed.msgBody && refreshed.type === type) {
						msgBody = refreshed.msgBody;
						buffer = await downloadViewOnceMedia(msgBody, mediaKeyType);
					}
				} catch {}
			}
		}

		if (!buffer || !buffer.length) {
			const isAndroid =
				process.argv.includes("--android") ||
				(Array.isArray(global.browser)
					? String(global.browser[1] || "")
							.toLowerCase()
							.includes("android")
					: String(global.browser || process.env.BOT_BROWSER || "")
							.toLowerCase()
							.startsWith("android"));
			if (!hasViewOnceMediaPayload(msgBody) && !isAndroid) {
				return m.reply('❌ Media view-once tidak dikirim oleh server WhatsApp ke sesi Web.\nUntuk membuka view-once, aktifkan mode *Android Companion* (global.browser = "android" atau flag --android, lalu login ulang via QR pada akun WA personal).');
			}
			return m.reply("❌ Media view-once tidak bisa diunduh (mungkin sudah kedaluwarsa atau rusak).");
		}

		const payload =
			type === "imageMessage"
				? { image: buffer, caption: textContent }
				: type === "videoMessage"
					? { video: buffer, caption: textContent, mimetype: msgBody?.mimetype || "video/mp4" }
					: type === "audioMessage"
						? { audio: buffer, mimetype: msgBody?.mimetype || "audio/ogg; codecs=opus", ptt: Boolean(msgBody?.ptt) }
						: type === "stickerMessage"
							? { sticker: buffer }
							: {
									document: buffer,
									mimetype: msgBody?.mimetype || "application/octet-stream",
									fileName: msgBody?.fileName || `viewonce-${Date.now()}`,
									caption: textContent,
								};
		return await sock.sendMessage(m.chat, payload, { quoted: m });
	}

	let inner;
	try {
		inner = structuredClone(content);
	} catch {
		inner = JSON.parse(JSON.stringify(content));
	}
	const innerType = pickViewOnceType(inner);
	if (innerType && inner[innerType] && typeof inner[innerType] === "object") {
		delete inner[innerType].viewOnce;
	}
	try {
		return await sock.relayMessage(m.chat, inner, {});
	} catch {
		return m.reply("Media Tidak Valid!");
	}
}

// [SYSTEM]
const errorCache = {};
const usedCommandRecently = new Set();

const antiSpam = {
	isFiltered: (from) => !!usedCommandRecently.has(from),
	addFilter: (from) => {
		if (usedCommandRecently.has(from)) return;
		usedCommandRecently.add(from);
		setTimeout(() => usedCommandRecently.delete(from), 5000);
	},
};

function assertInstalled(cmd, name, code) {
	try {
		execSync(cmd, { stdio: "ignore" });
	} catch {
		console.error(chalk.redBright(`❌  ${name} is not installed or not in PATH.`) + `\nPlease install it first and run the script again.\n`);
		process.exit(code);
	}
}

function patchSettingsArray(content, globalKey, addVal, removeVal) {
	const regex = new RegExp(`global\\.${globalKey}\\s*=\\s*\\[(.*?)\\]`, "s");
	const match = content.match(regex);
	if (!match) return content;
	let list = [];
	try {
		list = JSON.parse(`[${match[1]}]`);
	} catch {
		list = match[1].trim() ? match[1].split(",").map((v) => v.trim().replace(/^['"]|['"]$/g, "")) : [];
	}
	if (!Array.isArray(list)) list = [String(list)];
	if (addVal && !list.includes(addVal)) list.push(addVal);
	if (removeVal) list = list.filter((v) => v !== removeVal);
	if (global[globalKey]) global[globalKey] = list;
	return content.replace(regex, `global.${globalKey} = ${JSON.stringify(list)}`);
}

async function updateSettings({ filePath, owner, author, apikey, botname, packname, neosantara, setPrefixArray, setBadwordArray, my, addNewApi, locale, timezone, addPrefix, removePrefix, newMess, addBadword, removeBadword, setLimitRole, setMoneyRole, setLimitMap, setMoneyMap, menuImage }) {
	let content = fs.readFileSync(filePath, "utf8");
	if (owner) {
		const arr = Array.isArray(owner) ? owner : [String(owner)];
		content = content.replace(/global\.owner\s*=\s*\[.*?\]/s, `global.owner = ${JSON.stringify(arr)}`);
		global.owner = arr;
	}
	if (author) {
		content = content.replace(/global\.author\s*=\s*['"`].*?['"`]/, `global.author = ${JSON.stringify(author)}`);
		global.author = author;
	}
	if (apikey) {
		content = content.replace(/(global\.APIKeys\s*=\s*\{[\s\S]*?['"]https:\/\/(?:naze\.dev\/api\/v1|api\.naze\.biz\.id)['"]\s*:\s*)(['"])[^'"]*\2/, `$1$2${apikey}$2`);
		if (global.APIKeys) global.APIKeys[global.APIs.naze] = apikey;
		getNazeClient();
	}
	if (botname) {
		content = content.replace(/global\.botname\s*=\s*['"`].*?['"`]/, `global.botname = ${JSON.stringify(botname)}`);
		global.botname = botname;
	}
	if (packname) {
		content = content.replace(/global\.packname\s*=\s*['"`].*?['"`]/, `global.packname = ${JSON.stringify(packname)}`);
		global.packname = packname;
	}
	if (menuImage !== undefined) {
		if (content.match(/global\.menuImage\s*=\s*['"`].*?['"`]/)) {
			content = content.replace(/global\.menuImage\s*=\s*['"`].*?['"`]/, `global.menuImage = ${JSON.stringify(menuImage)}`);
		} else {
			content = content.replace(/(global\.fake\s*=\s*\{)/, `global.menuImage = ${JSON.stringify(menuImage)};\n\n$1`);
		}
		global.menuImage = menuImage;
	}
	if (locale) {
		const validLocale = resolveLocale(locale, resolveLocale(global.locale, "en"));
		content = content.replace(/global\.locale\s*=\s*['"`].*?['"`]/, `global.locale = ${JSON.stringify(validLocale)}`);
		global.locale = validLocale;
	}
	if (timezone) {
		const validTz = resolveTimeZone(timezone, resolveTimeZone(global.timezone, "Asia/Jakarta"));
		content = content.replace(/global\.timezone\s*=\s*['"`].*?['"`]/, `global.timezone = ${JSON.stringify(validTz)}`);
		global.timezone = validTz;
	}
	if (neosantara) {
		content = content.replace(/(global\.APIKeys\s*=\s*\{[\s\S]*?['"]https:\/\/api\.neosantara\.xyz\/v1['"]\s*:\s*)(['"])[^'"]*\2/, `$1$2${neosantara}$2`);
		if (global.APIKeys) global.APIKeys[global.APIs.neosantara] = neosantara;
	}
	if (my) {
		content = content.replace(/global\.my\s*=\s*\{[\s\S]*?\}/, `global.my = ${JSON.stringify(my, null, "\t").replace(/"([^"]+)":/g, "$1:")}`);
		global.my = my;
	}
	if (addNewApi && addNewApi.name && addNewApi.url) {
		const { name, url, key = "" } = addNewApi;
		if (!content.includes(url)) {
			content = content.replace(/(global\.APIs\s*=\s*\{)([\s\S]*?)(\})/, (match, start, inner, end) => {
				let body = inner.trimEnd();
				if (body && !body.endsWith(",")) body += ",";
				return `${start}${body}\n  ${name}: ${JSON.stringify(url)},\n${end}`;
			});
			if (global.APIs) global.APIs[name] = url;
		}
		if (key) {
			content = content.replace(/(global\.APIKeys\s*=\s*\{)([\s\S]*?)(\})/, (match, start, inner, end) => {
				let body = inner.trimEnd();
				if (body && !body.endsWith(",")) body += ",";
				return `${start}${body}\n  ${JSON.stringify(url)}: ${JSON.stringify(key)},\n${end}`;
			});
			if (global.APIKeys) global.APIKeys[url] = key;
		}
	}
	if (setPrefixArray) {
		const arr = Array.isArray(setPrefixArray) ? setPrefixArray : [String(setPrefixArray)];
		content = content.replace(/global\.listprefix\s*=\s*\[.*?\]/s, `global.listprefix = ${JSON.stringify(arr)}`);
		if (global.listprefix) global.listprefix = arr;
	}
	if (setBadwordArray) {
		const arr = Array.isArray(setBadwordArray) ? setBadwordArray : [String(setBadwordArray)];
		content = content.replace(/global\.badWords\s*=\s*\[.*?\]/s, `global.badWords = ${JSON.stringify(arr)}`);
		if (global.badWords) global.badWords = arr;
	}
	if (setLimitMap && typeof setLimitMap === "object") {
		for (const [role, value] of Object.entries(setLimitMap)) {
			content = content.replace(/global\.limit\s*=\s*\{([\s\S]*?)\}/, (match, body) => `global.limit = {${body.replace(new RegExp(`(${role}\\s*:\\s*)\\d+`), `$1${value}`)}}`);
			if (global.limit) global.limit[role] = parseInt(value) || value;
		}
	}
	if (setMoneyMap && typeof setMoneyMap === "object") {
		for (const [role, value] of Object.entries(setMoneyMap)) {
			content = content.replace(/global\.money\s*=\s*\{([\s\S]*?)\}/, (match, body) => `global.money = {${body.replace(new RegExp(`(${role}\\s*:\\s*)\\d+`), `$1${value}`)}}`);
			if (global.money) global.money[role] = parseInt(value) || value;
		}
	}
	if (setLimitRole) {
		const { role, value } = setLimitRole;
		content = content.replace(/global\.limit\s*=\s*\{([\s\S]*?)\}/, (match, body) => {
			const updated = body.replace(new RegExp(`(${role}\\s*:\\s*)\\d+`), `$1${value}`);
			return `global.limit = {${updated}}`;
		});
		if (global.limit) global.limit[role] = parseInt(value) || value;
	}
	if (setMoneyRole) {
		const { role, value } = setMoneyRole;
		content = content.replace(/global\.money\s*=\s*\{([\s\S]*?)\}/, (match, body) => {
			const updated = body.replace(new RegExp(`(${role}\\s*:\\s*)\\d+`), `$1${value}`);
			return `global.money = {${updated}}`;
		});
		if (global.money) global.money[role] = parseInt(value) || value;
	}
	if (addPrefix || removePrefix) {
		content = patchSettingsArray(content, "listprefix", addPrefix, removePrefix);
	}
	if (addBadword || removeBadword) {
		content = patchSettingsArray(content, "badWords", addBadword, removeBadword);
	}
	if (newMess) {
		const messString = JSON.stringify(newMess, null, "\t").replace(/"([^"]+)":/g, "$1:");
		content = content.replace(/global\.mess\s*=\s*\{[\s\S]*?\}/, `global.mess = ${messString}`);
		global.mess = newMess;
	}
	fs.writeFileSync(filePath, content, "utf8");
	return true;
}

function tarBackup(source, output) {
	return new Promise((resolve, reject) => {
		exec(`tar -czf ${output} --exclude=${output} --exclude='./node_modules' --exclude='./backup' --exclude='./.git' --exclude='./backup_before_update' ${source}`, (err) => {
			if (err) return reject(err);
			resolve(output);
		});
	});
}

function rotateBackups(backupDir = "./backup", maxKeep = 5) {
	try {
		const targetDir = path.resolve(ROOT_DIR, backupDir);
		if (!fs.existsSync(targetDir)) return [];
		const files = fs
			.readdirSync(targetDir)
			.filter((file) => /^backup_.*\.zip$/i.test(file))
			.map((file) => {
				const fullPath = path.join(targetDir, file);
				try {
					const stat = fs.statSync(fullPath);
					return { file, fullPath, mtime: stat.mtimeMs };
				} catch {
					return { file, fullPath, mtime: 0 };
				}
			})
			.sort((a, b) => (b.mtime !== a.mtime ? b.mtime - a.mtime : b.file.localeCompare(a.file)));

		const deleted = [];
		if (files.length > maxKeep) {
			const toRemove = files.slice(maxKeep);
			for (const item of toRemove) {
				try {
					fs.unlinkSync(item.fullPath);
					deleted.push(item.file);
					console.log(chalk.yellow(`[BACKUP ROTATION] Removed old backup archive: ${item.file}`));
				} catch (err) {
					console.error(chalk.red(`[BACKUP ROTATION] Failed to remove ${item.file}:`, err.message));
				}
			}
		}
		return deleted;
	} catch (e) {
		console.error(chalk.red("[BACKUP ROTATION] Error rotating backups:", e.message));
		return [];
	}
}

const runInstallCmd = (cmd) =>
	new Promise((resolve, reject) => {
		const child = exec(cmd, { cwd: ROOT_DIR, maxBuffer: 10 * 1024 * 1024, timeout: 300000 }, (err) => {
			if (err) reject(err);
			else resolve();
		});
		child.stdout?.pipe(process.stdout);
		child.stderr?.pipe(process.stderr);
	});

async function runUpdate() {
	if (global._isUpdating) return { status: "busy", updated: false };
	global._isUpdating = true;
	const isTermux = process.env.PREFIX && process.env.PREFIX.includes("com.termux");
	const INSTALL_CMD = isTermux ? "yarn" : "npm install";
	const backupPath = path.join(ROOT_DIR, "backup_before_update");
	const zipPath = path.join(ROOT_DIR, "update.zip");
	const extractPath = path.join(ROOT_DIR, "update_temp");
	try {
		console.log(chalk.cyanBright("[INFO] Checking version in package.json..."));

		const localPkgPath = path.join(ROOT_DIR, "package.json");
		let localVersion = "unknown";
		let localPkg = { dependencies: {} };

		if (fs.existsSync(localPkgPath)) {
			localPkg = JSON.parse(fs.readFileSync(localPkgPath, "utf-8"));
			localVersion = localPkg.version || "unknown";
		}

		const versionRes = await fetch(VERSION_URL, { signal: AbortSignal.timeout(10000) });
		if (!versionRes.ok) throw new Error(`HTTP ${versionRes.status} saat mengecek versi remote`);
		const remotePkg = await versionRes.json();
		const remoteVersion = remotePkg.version;

		if (!remoteVersion) {
			throw new Error("Failed to fetch version from remote package.json");
		}

		if (localVersion === remoteVersion) {
			console.log(chalk.greenBright(`[INFO] Version matches target repository (${localVersion}). No synchronization needed.`));
			return { status: "up_to_date", updated: false, localVersion, remoteVersion };
		}

		console.log(chalk.yellowBright(`[UPDATE] Version difference detected! Starting synchronization: ${localVersion} → ${remoteVersion}`));

		const localDeps = localPkg.dependencies || {};
		const remoteDeps = remotePkg.dependencies || {};

		const addedDeps = [];
		const removedDeps = [];
		const changedDeps = [];

		for (const [dep, version] of Object.entries(remoteDeps)) {
			if (!localDeps[dep]) {
				addedDeps.push(dep);
			} else if (localDeps[dep] !== version) {
				changedDeps.push(`${dep} (${localDeps[dep]} -> ${version})`);
			}
		}

		for (const dep of Object.keys(localDeps)) {
			if (!remoteDeps[dep]) {
				removedDeps.push(dep);
			}
		}

		let needsNpmInstall = false;
		if (addedDeps.length || removedDeps.length || changedDeps.length) {
			console.log(chalk.magentaBright("\n[DEPENDENCY CHANGES DETECTED]"));
			if (addedDeps.length) console.log(chalk.greenBright(`  [+] Added: ${addedDeps.join(", ")}`));
			if (removedDeps.length) console.log(chalk.redBright(`  [-] Removed: ${removedDeps.join(", ")}`));
			if (changedDeps.length) console.log(chalk.yellowBright(`  [~] Changed: ${changedDeps.join(", ")}`));
			console.log();

			if (addedDeps.length || changedDeps.length) needsNpmInstall = true;
		} else {
			console.log(chalk.gray("[INFO] No dependency changes detected."));
		}

		console.log(chalk.cyan("[INFO] Creating backup..."));
		await fs.promises.rm(backupPath, { recursive: true, force: true });
		await fs.promises.mkdir(backupPath, { recursive: true });

		const rootItems = fs.readdirSync(ROOT_DIR);
		for (const item of rootItems) {
			if (["backup_before_update", "update.zip", "update_temp", "node_modules", "backup", ".git"].includes(item)) {
				continue;
			}
			const itemPath = path.join(ROOT_DIR, item);
			const targetBackupPath = path.join(backupPath, item);
			await fs.promises.cp(itemPath, targetBackupPath, { recursive: true, force: true });
		}

		console.log(chalk.cyan("[INFO] Downloading repository source code..."));
		const response = await fetch(SERVER_ZIP, { dispatcher: customDispatcher, signal: AbortSignal.timeout(60000) });
		if (!response.ok) throw new Error("HTTP error! status: " + response.status);

		const writer = fs.createWriteStream(zipPath);
		const webStream = Readable.fromWeb(response.body);
		webStream.pipe(writer);

		await new Promise((resolve, reject) => {
			webStream.on("error", reject);
			writer.on("finish", resolve);
			writer.on("error", reject);
		});

		console.log(chalk.cyan("[INFO] Extracting files..."));
		const unzipperMod = await import("unzipper");
		const unzipper = unzipperMod.default || unzipperMod;
		await fs
			.createReadStream(zipPath)
			.pipe(unzipper.Extract({ path: extractPath }))
			.promise();

		const folders = fs.readdirSync(extractPath);
		if (!folders.length) {
			throw new Error("Extracted folder is empty");
		}

		const sourceBase = path.join(extractPath, folders[0]);
		const items = fs.readdirSync(sourceBase);

		console.log(chalk.cyan("[INFO] Replacing files..."));

		for (const item of items) {
			if (WHITELIST.includes(item)) {
				console.log(chalk.gray(`[SKIP] ${item}`));
				continue;
			}

			const sourcePath = path.join(sourceBase, item);
			const targetPath = path.join(ROOT_DIR, item);

			await fs.promises.cp(sourcePath, targetPath, {
				force: true,
				recursive: true,
			});
			console.log(chalk.green(`[REPLACED] ${item}`));
		}

		console.log(chalk.cyan("[INFO] Cleaning up temporary files..."));
		await fs.promises.rm(zipPath, { recursive: true, force: true });
		await fs.promises.rm(extractPath, { recursive: true, force: true });

		let installFailed = false;
		if (needsNpmInstall) {
			console.log(chalk.cyanBright(`\n[INFO] Auto-installing new dependencies using "${INSTALL_CMD}"... (Please wait)`));
			try {
				await runInstallCmd(INSTALL_CMD);
				console.log(chalk.greenBright("[SUCCESS] Dependencies installed successfully."));
			} catch (npmErr) {
				console.log(chalk.redBright(`[ERROR] Failed during ${INSTALL_CMD}: ${npmErr.message}`));
				if (addedDeps.length > 0) throw new Error(`Dependency install failed: ${npmErr.message}`);
				installFailed = true;
			}
		}

		console.log(chalk.greenBright("\n[SUCCESS] Version synchronization completed successfully!"));
		console.log(chalk.greenBright(`[INFO] Current version: ${remoteVersion}\n`));
		await fs.promises.rm(backupPath, { recursive: true, force: true });
		return { status: "updated", updated: true, fromVersion: localVersion, toVersion: remoteVersion, installFailed };
	} catch (err) {
		console.log(chalk.redBright(`\n[ERROR] Process failed: ${err.message}`));
		await fs.promises.rm(zipPath, { recursive: true, force: true }).catch(() => {});
		await fs.promises.rm(extractPath, { recursive: true, force: true }).catch(() => {});

		let rolledBack = false;
		if (fs.existsSync(backupPath)) {
			console.log(chalk.yellowBright("[ROLLBACK] Reverting to previous version..."));
			try {
				const backupItems = fs.readdirSync(backupPath);
				for (const item of backupItems) {
					const bItemPath = path.join(backupPath, item);
					const rItemPath = path.join(ROOT_DIR, item);
					await fs.promises.cp(bItemPath, rItemPath, { force: true, recursive: true });
				}

				console.log(chalk.cyan(`[ROLLBACK] Restoring previous node_modules (running ${INSTALL_CMD})...`));
				await runInstallCmd(INSTALL_CMD).catch(() => {});
				await fs.promises.rm(backupPath, { recursive: true, force: true }).catch(() => {});
				rolledBack = true;
				console.log(chalk.greenBright("[ROLLBACK] Revert complete. System restored."));
			} catch (rollbackErr) {
				console.log(chalk.redBright(`[ERROR] Rollback failed: ${rollbackErr.message}`));
			}
		}
		return { status: "error", updated: false, error: err.message, rolledBack };
	} finally {
		global._isUpdating = false;
	}
}

// [EXPORTS]
export {
	unsafeAgent,
	customDispatcher,
	getBuffer,
	getStream,
	fetchJson,
	getSizeMedia,
	UguuSe,
	sleep,
	getUptime,
	runtime,
	clockString,
	formatDate,
	resolveTimeZone,
	resolveLocale,
	getCachedTimeInfo,
	getRandom,
	pickRandom,
	formatp,
	normalize,
	encodeToLetters,
	parseMention,
	isUrl,
	extractUrl,
	levenshtein,
	similarity,
	fixBytes,
	reSize,
	generateProfilePicture,
	validateMenuThumbnail,
	saveMenuThumbnail,
	THUMB_JPEG,
	THUMB_JPG,
	isValidNazeKey,
	getNazeClient,
	verifyNazeApiKey,
	compressMessage,
	decompressMessage,
	VIEW_ONCE_WRAPPERS,
	CONTAINER_WRAPPERS,
	unwrapViewOnce,
	pickViewOnceType,
	extractViewOnceTarget,
	downloadViewOnceMedia,
	readViewOnce,
	errorCache,
	antiSpam,
	assertInstalled,
	updateSettings,
	tarBackup,
	rotateBackups,
	runUpdate,
};
