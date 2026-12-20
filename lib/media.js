import "../settings.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import ff from "fluent-ffmpeg";
import webp from "node-webpmux";
import { spawn, execFileSync } from "child_process";
import { PassThrough } from "stream";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const getRandomFile = (ext) => `${crypto.randomBytes(6).toString("hex")}.${ext}`;

let _supportsFpsMode = null;
function getFpsModeArgs(mode = "vfr") {
	if (_supportsFpsMode === null) {
		try {
			const out = execFileSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 5000 });
			const m = out.match(/ffmpeg version\s+n?(\d+)\.(\d+)/i);
			_supportsFpsMode = m ? Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2]) >= 1) : true;
		} catch {
			_supportsFpsMode = true;
		}
	}
	return _supportsFpsMode ? ["-fps_mode", mode] : ["-vsync", mode === "passthrough" ? "0" : mode];
}

function ffmpeg(inputStream, args = [], outFormat = "", timeoutMs = 120000) {
	const passThrough = new PassThrough();
	const child = spawn("ffmpeg", ["-y", "-i", "pipe:0", ...args, "-f", outFormat, "pipe:1"]);
	const killTimer = setTimeout(() => {
		if (!child.killed) {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
		passThrough.destroy(new Error("FFmpeg timed out"));
	}, timeoutMs);
	killTimer.unref?.();

	child.on("error", (err) => {
		clearTimeout(killTimer);
		passThrough.destroy(err);
	});
	child.on("close", (code) => {
		clearTimeout(killTimer);
		if (code !== 0) {
			passThrough.destroy(new Error(`FFmpeg exited with code ${code}`));
		}
	});

	child.stdin.on("error", () => {});
	inputStream.pipe(child.stdin);
	inputStream.on("error", (err) => {
		clearTimeout(killTimer);
		child.stdin.destroy();
		passThrough.destroy(err);
	});

	passThrough.on("close", () => {
		clearTimeout(killTimer);
		if (!child.killed) {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
	});

	child.stdout.pipe(passThrough);

	return passThrough;
}

function toAudio(inputStream) {
	return ffmpeg(inputStream, ["-vn", "-ac", "2", "-b:a", "128k", "-ar", "44100"], "mp3");
}

function toPTT(inputStream) {
	return ffmpeg(inputStream, ["-vn", "-c:a", "libopus", "-b:a", "128k", "-vbr", "on", "-compression_level", "10"], "opus");
}

function toVideo(inputStream) {
	return ffmpeg(inputStream, ["-c:v", "libx264", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-crf", "30", "-preset", "veryfast", "-movflags", "frag_keyframe+empty_moov"], "mp4");
}

function toGif(inputStream) {
	return ffmpeg(inputStream, ["-an", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-movflags", "frag_keyframe+empty_moov"], "mp4");
}

function toImage(inputStream) {
	return ffmpeg(inputStream, ["-frames:v", "1", "-c:v", "png"], "image2pipe");
}

async function gifToWebp(inputStream) {
	const tmpFileOut = path.join(__dirname, "../database/temp", getRandomFile("webp"));
	try {
		await new Promise((resolve, reject) => {
			ff()
				.input(inputStream)
				.on("error", reject)
				.on("end", () => resolve(true))
				.addOutputOptions(["-vf", "scale=512:512:force_original_aspect_ratio=decrease", "-loop", "0", "-preset", "default", "-an", ...getFpsModeArgs("vfr")])
				.toFormat("webp")
				.save(tmpFileOut);
		});
		return tmpFileOut;
	} catch (e) {
		await fs.promises.unlink(tmpFileOut).catch(() => {});
		throw new Error(`Error convert gifToWebp: ${e.message}`);
	}
}

async function imageToWebp(inputStream) {
	const tmpFileOut = path.join(__dirname, "../database/temp", getRandomFile("webp"));
	try {
		await new Promise((resolve, reject) => {
			ff()
				.input(inputStream)
				.on("error", reject)
				.on("end", () => resolve(true))
				.addOutputOptions(["-vcodec", "libwebp", "-vf", "scale=500:500:force_original_aspect_ratio=decrease,setsar=1, pad=500:500:-1:-1:color=white@0.0, split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse", "-loop", "0", "-preset", "default"])
				.toFormat("webp")
				.save(tmpFileOut);
		});
		return tmpFileOut;
	} catch (e) {
		await fs.promises.unlink(tmpFileOut).catch(() => {});
		throw new Error(`Error convert imageToWebp: ${e.message}`);
	}
}

async function videoToWebp(inputStream) {
	const tmpFileOut = path.join(__dirname, "../database/temp", getRandomFile("webp"));
	try {
		await new Promise((resolve, reject) => {
			ff()
				.input(inputStream)
				.on("error", reject)
				.on("end", () => resolve(true))
				.addOutputOptions([
					"-vcodec",
					"libwebp",
					"-vf",
					"scale='min(320,iw)':min'(320,ih)':force_original_aspect_ratio=decrease,fps=15, pad=320:320:-1:-1:color=white@0.0, split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse",
					"-loop",
					"0",
					"-ss",
					"00:00:00",
					"-t",
					"00:00:05",
					"-preset",
					"default",
					"-an",
					...getFpsModeArgs("vfr"),
				])
				.toFormat("webp")
				.save(tmpFileOut);
		});
		return tmpFileOut;
	} catch (e) {
		await fs.promises.unlink(tmpFileOut).catch(() => {});
		throw new Error(`Error convert videoToWebp: ${e.message}`);
	}
}

async function writeExif(inputStream, data, mimeType) {
	const tempDir = path.join(__dirname, "../database/temp");
	if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
	const tmpFileOut = path.join(tempDir, getRandomFile("webp"));
	let wMediaTmp;
	try {
		if (/webp/.test(mimeType)) {
			wMediaTmp = path.join(tempDir, getRandomFile("webp"));
			const writeStream = fs.createWriteStream(wMediaTmp);
			await new Promise((resolve, reject) => {
				inputStream.pipe(writeStream);
				inputStream.on("error", reject);
				writeStream.on("error", reject);
				writeStream.on("finish", resolve);
			});
		} else if (/image\/gif/.test(mimeType)) {
			wMediaTmp = await gifToWebp(inputStream);
		} else if (/jpeg|jpg|png/.test(mimeType)) {
			wMediaTmp = await imageToWebp(inputStream);
		} else if (/video/.test(mimeType)) {
			wMediaTmp = await videoToWebp(inputStream);
		} else {
			throw new Error("Format tidak didukung");
		}

		if (data) {
			const img = new webp.Image();
			const {
				wra = data.pack_id ? data.pack_id : global.author ? global.author : "naze-dev",
				wrb = data.packname ? data.packname : global.packname ? global.packname : "Bot WhatsApp",
				wrc = data.author ? data.author : global.author ? global.author : "Nazedev",
				wrd = data.categories ? data.categories : [""],
				wre = data.isAvatar ? data.isAvatar : 0,
				...wrf
			} = data;
			const json = { "sticker-pack-id": wra, "sticker-pack-name": wrb, "sticker-pack-publisher": wrc, emojis: wrd, "is-avatar-sticker": wre, wrf };
			const exifAttr = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
			const jsonBuff = Buffer.from(JSON.stringify(json), "utf-8");
			const exif = Buffer.concat([exifAttr, jsonBuff]);
			exif.writeUIntLE(jsonBuff.length, 14, 4);
			await img.load(wMediaTmp);
			img.exif = exif;
			await img.save(tmpFileOut);

			await fs.promises.unlink(wMediaTmp).catch(() => {});

			const finalStream = fs.createReadStream(tmpFileOut);
			finalStream.on("close", () => {
				fs.promises.unlink(tmpFileOut).catch(() => {});
			});
			return finalStream;
		}

		const finalStream = fs.createReadStream(wMediaTmp);
		finalStream.on("close", () => {
			fs.promises.unlink(wMediaTmp).catch(() => {});
		});
		return finalStream;
	} catch (e) {
		if (wMediaTmp) await fs.promises.unlink(wMediaTmp).catch(() => {});
		if (tmpFileOut) await fs.promises.unlink(tmpFileOut).catch(() => {});
		throw new Error(`Error writeExif: ${e.message}`);
	}
}

export { toAudio, toPTT, toVideo, toGif, toImage, ffmpeg, imageToWebp, videoToWebp, writeExif, gifToWebp };
