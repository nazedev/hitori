import fs from "fs";
import path from "path";
import crypto from "crypto";
import { exec } from "child_process";

const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let _ytdlPromise;
async function getYtdl() {
	if (!_ytdlPromise) {
		_ytdlPromise = import("ytdl-core").then((mod) => mod.default || mod);
	}
	return _ytdlPromise;
}

async function bytesToSize(bytes) {
	const num = Number(bytes);
	const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
	if (!num || isNaN(num)) return "n/a";
	const i = parseInt(Math.floor(Math.log(num) / Math.log(1024)), 10);
	if (i === 0) return `${num} ${sizes[i]}`;
	return `${(num / 1024 ** i).toFixed(1)} ${sizes[i]}`;
}

async function downloadMediaBuffer(url, extraHeaders = {}, timeoutMs = 45000) {
	const res = await fetch(url, {
		headers: {
			"user-agent": DEFAULT_UA,
			...extraHeaders,
		},
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
	if (mime.includes("text/html")) throw new Error("Response is HTML, not media");
	const buffer = Buffer.from(await res.arrayBuffer());
	if (!buffer.length) throw new Error("Empty media buffer");
	return { buffer, mime };
}

async function ytMp4(url, options) {
	const ytdl = await getYtdl();
	let audioPath = null;
	let videoPath = null;
	let outputPath = null;
	try {
		const getUrl = await ytdl.getInfo(url, options);
		const uid = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
		audioPath = path.join("./database/temp", `audio_${uid}.mp4`);
		videoPath = path.join("./database/temp", `video_${uid}.mp4`);
		outputPath = path.join("./database/temp", `output_${uid}.mp4`);
		await new Promise((resolve, reject) => {
			ytdl(url, { format: ytdl.chooseFormat(getUrl.formats, { quality: "highestaudio", filter: "audioonly" }) })
				.pipe(fs.createWriteStream(audioPath))
				.on("finish", resolve)
				.on("error", reject);
		});
		await new Promise((resolve, reject) => {
			ytdl(url, { format: ytdl.chooseFormat(getUrl.formats, { quality: "highestvideo", filter: "videoonly" }) })
				.pipe(fs.createWriteStream(videoPath))
				.on("finish", resolve)
				.on("error", reject);
		});
		await new Promise((resolve, reject) => {
			exec(`ffmpeg -i "${videoPath}" -i "${audioPath}" -c:v copy -c:a aac "${outputPath}"`, { timeout: 120000 }, (error) => {
				if (error) return reject(new Error(`ffmpeg error: ${error.message}`));
				resolve();
			});
		});

		return {
			title: getUrl.videoDetails.title,
			result: outputPath,
			thumb: getUrl.player_response?.microformat?.playerMicroformatRenderer?.thumbnail?.thumbnails?.[0]?.url || getUrl.videoDetails?.thumbnails?.[0]?.url || "",
			views: getUrl.videoDetails.viewCount,
			likes: getUrl.videoDetails.likes,
			dislike: getUrl.videoDetails.dislikes,
			channel: getUrl.videoDetails.ownerChannelName,
			uploadDate: getUrl.videoDetails.uploadDate,
			desc: getUrl.videoDetails.description,
		};
	} catch (error) {
		if (outputPath) await fs.promises.unlink(outputPath).catch(() => {});
		throw error;
	} finally {
		if (audioPath) await fs.promises.unlink(audioPath).catch(() => {});
		if (videoPath) await fs.promises.unlink(videoPath).catch(() => {});
	}
}

async function ytMp4Stream(url, options) {
	const ytdl = await getYtdl();
	const getUrl = await ytdl.getInfo(url, options);
	const format = ytdl.chooseFormat(getUrl.formats, { filter: "audioandvideo", quality: "highest" });
	if (!format) throw new Error("Tidak dapat menemukan format video gabungan.");
	const stream = ytdl(url, { format });

	return {
		title: getUrl.videoDetails.title,
		stream,
		thumb: getUrl.player_response?.microformat?.playerMicroformatRenderer?.thumbnail?.thumbnails?.[0]?.url || getUrl.videoDetails?.thumbnails?.[0]?.url || "",
		views: getUrl.videoDetails.viewCount,
		likes: getUrl.videoDetails.likes,
		dislike: getUrl.videoDetails.dislikes,
		channel: getUrl.videoDetails.ownerChannelName,
		uploadDate: getUrl.videoDetails.uploadDate,
		desc: getUrl.videoDetails.description,
		mimeType: format.mimeType?.split(";")[0] || "video/mp4",
	};
}

async function ytMp3(url, options) {
	const ytdl = await getYtdl();
	const getUrl = await ytdl.getInfo(url, options);
	const audioFormats = (getUrl.formats || []).filter((f) => f.hasAudio && !f.hasVideo && f.url);
	const mp4Audio = audioFormats.filter((f) => /audio\/mp4/i.test(f.mimeType || "")).sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0));
	const anyAudio = audioFormats.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0));
	let chosen = mp4Audio[0] || anyAudio[0];
	if (!chosen) {
		chosen = ytdl.chooseFormat(getUrl.formats, { quality: "highestaudio", filter: "audioonly" });
	}
	if (!chosen?.url) {
		throw new Error("Format audio tidak ditemukan.");
	}
	const size = await bytesToSize(chosen.contentLength);
	const baseMime = chosen.mimeType?.split(";")[0] || "audio/mp4";
	return {
		title: getUrl.videoDetails.title,
		result: chosen.url,
		size,
		mimeType: baseMime === "audio/webm" ? "audio/ogg; codecs=opus" : "audio/mp4",
		thumb: getUrl.player_response?.microformat?.playerMicroformatRenderer?.thumbnail?.thumbnails?.[0]?.url || getUrl.videoDetails?.thumbnails?.[0]?.url || "",
		views: getUrl.videoDetails.viewCount,
		likes: getUrl.videoDetails.likes,
		dislike: getUrl.videoDetails.dislikes,
		channel: getUrl.videoDetails.ownerChannelName,
		uploadDate: getUrl.videoDetails.uploadDate,
		desc: getUrl.videoDetails.description,
	};
}

export { ytMp4, ytMp3, ytMp4Stream, downloadMediaBuffer };
