import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { select, confirm } from "@inquirer/prompts";

import { theme, showBanner, sectionHeader, statusLine, separator, logSuccess, logWarning, logError, logInfo, backChoice, BACK_VALUE } from "./helpers.js";
import { readDatabaseConfig } from "./settings-parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const CLONEBOT_DIR = path.join(ROOT, "database", "clonebot");

function isRemoteUrl(value) {
	return /^(mongodb(\+srv)?|mysql|postgres(ql)?)(\+srv)?:\/\//i.test(String(value || ""));
}

function isSslEnabled(url, opt) {
	if (opt?.ssl === true) return true;
	if (typeof opt?.auth === "object" && opt?.auth?.ssl === true) return true;
	return typeof url === "string" && (/tidbcloud|psdb|planetscale|supabase|neon|heroku|render|azure|rds\.amazonaws|cloud|aiven/i.test(url) || /ssl=true|tls=true|sslmode=require/i.test(url));
}

export function getMainSessionInfo() {
	const dbCfg = readDatabaseConfig();
	const rawPath = dbCfg?.path || "nazedev";
	const isRemote = isRemoteUrl(rawPath);
	const sessionName = "nazedev_" + crypto.createHash("md5").update(String(rawPath)).digest("hex").slice(0, 8);

	if (isRemote) {
		const dialect = /^mongodb/i.test(rawPath) ? "MongoDB" : /^mysql/i.test(rawPath) ? "MySQL" : "PostgreSQL";
		return {
			isRemote: true,
			rawPath,
			dialect,
			sessionName,
			options: dbCfg?.options,
		};
	}

	const folder = rawPath === "database.json" || !rawPath ? "nazedev" : rawPath;
	const absPath = path.isAbsolute(folder) ? folder : path.join(ROOT, folder);
	const exists = fs.existsSync(absPath);
	const hasCreds = exists && fs.existsSync(path.join(absPath, "creds.json"));
	let fileCount = 0;
	if (exists) {
		try {
			fileCount = fs.readdirSync(absPath).length;
		} catch {}
	}

	return {
		isRemote: false,
		rawPath,
		absPath,
		exists,
		hasCreds,
		fileCount,
		sessionName,
	};
}

function getJadibotSessions() {
	if (!fs.existsSync(CLONEBOT_DIR)) return [];
	try {
		return fs
			.readdirSync(CLONEBOT_DIR, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const absPath = path.join(CLONEBOT_DIR, entry.name);
				const hasCreds = fs.existsSync(path.join(absPath, "creds.json"));
				let fileCount = 0;
				try {
					fileCount = fs.readdirSync(absPath).length;
				} catch {}
				return {
					name: entry.name,
					absPath,
					hasCreds,
					fileCount,
				};
			});
	} catch {
		return [];
	}
}

async function clearRemoteSession(rawPath, sessionName, options) {
	if (/^mongodb/i.test(rawPath)) {
		const mod = await import("mongoose");
		const mongoose = mod.default || mod;
		const useSsl = isSslEnabled(rawPath, options);
		const conn = await mongoose
			.createConnection(rawPath, {
				serverSelectionTimeoutMS: 5000,
				...(useSsl ? { tls: true } : {}),
			})
			.asPromise();
		try {
			const schema = new mongoose.Schema({
				session: { type: String, required: true },
				identifier: { type: String, required: true },
				value: { type: String, required: true },
			});
			const AuthModel = conn.models.baileys_auth || conn.model("baileys_auth", schema, "baileys_auth");
			const result = await AuthModel.deleteMany({ session: sessionName });
			return result?.deletedCount ?? 0;
		} finally {
			await conn.close().catch(() => {});
		}
	}

	if (/^mysql/i.test(rawPath)) {
		const mysql = (await import("mysql2/promise")).default;
		const useSsl = isSslEnabled(rawPath, options);
		const pool = mysql.createPool({
			uri: rawPath,
			connectTimeout: 5000,
			...(useSsl ? { ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true } } : {}),
		});
		try {
			const [res] = await pool.execute("DELETE FROM `baileys_auth` WHERE session = ?", [sessionName]);
			return res?.affectedRows ?? 0;
		} finally {
			await pool.end().catch(() => {});
		}
	}

	if (/^postgres/i.test(rawPath)) {
		const pg = (await import("pg")).default;
		const useSsl = isSslEnabled(rawPath, options);
		const cleanUrl = rawPath.replace(/([?&])sslmode=[^&]+(&|$)/i, "$1").replace(/[?&]$/, "");
		const pool = new pg.Pool({
			connectionString: cleanUrl,
			connectionTimeoutMillis: 5000,
			...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
		});
		try {
			const res = await pool.query("DELETE FROM baileys_auth WHERE session = $1", [sessionName]);
			return res?.rowCount ?? 0;
		} finally {
			await pool.end().catch(() => {});
		}
	}

	return 0;
}

async function pauseBack() {
	console.log("");
	await select({
		message: "Press Enter to continue",
		choices: [backChoice("Continue")],
	});
}

async function handleMainSessionReset(info) {
	if (!info.isRemote && !info.exists) {
		logWarning("Main bot session folder does not exist yet (nothing to delete).");
		await pauseBack();
		return;
	}

	const targetDesc = info.isRemote ? `${info.dialect} session (${info.sessionName})` : info.absPath;
	const ok = await confirm({
		message: `Delete main bot session at ${targetDesc}? You will need to pair/scan QR again.`,
		default: false,
	});

	if (!ok) {
		logInfo("Cancelled. Main bot session was not modified.");
		await pauseBack();
		return;
	}

	try {
		if (info.isRemote) {
			const deleted = await clearRemoteSession(info.rawPath, info.sessionName, info.options);
			logSuccess(`Main bot remote session cleared (${deleted} record(s) removed).`);
		} else {
			fs.rmSync(info.absPath, { recursive: true, force: true });
			logSuccess(`Main bot session deleted: ${info.absPath}`);
		}
	} catch (err) {
		logError(`Failed to delete main bot session: ${err.message}`);
	}

	await pauseBack();
}

async function handleManageJadibot(sessions) {
	if (sessions.length === 0) {
		logWarning(`No jadibot sessions found in ${CLONEBOT_DIR}`);
		await pauseBack();
		return;
	}

	const selected = await select({
		message: "Select a jadibot session to delete:",
		choices: [
			...sessions.map((s) => ({
				name: `${s.hasCreds ? theme.accent("●") : theme.warning("○")} ${s.name} ${theme.dim(`(${s.fileCount} files)`)}`,
				value: s.name,
			})),
			backChoice("Cancel"),
		],
	});

	if (selected === BACK_VALUE) return;

	const target = sessions.find((s) => s.name === selected);
	if (!target) return;

	const ok = await confirm({
		message: `Delete jadibot session "${target.name}" (${target.absPath})?`,
		default: false,
	});

	if (!ok) {
		logInfo("Cancelled. Jadibot session was not modified.");
		await pauseBack();
		return;
	}

	try {
		fs.rmSync(target.absPath, { recursive: true, force: true });
		logSuccess(`Jadibot session "${target.name}" deleted.`);
	} catch (err) {
		logError(`Failed to delete jadibot session: ${err.message}`);
	}

	await pauseBack();
}

async function handleClearAllJadibot(sessions) {
	if (sessions.length === 0) {
		logWarning("No jadibot sessions to clear.");
		await pauseBack();
		return;
	}

	const ok = await confirm({
		message: `Delete ALL ${sessions.length} jadibot session(s) in ${CLONEBOT_DIR}?`,
		default: false,
	});

	if (!ok) {
		logInfo("Cancelled.");
		await pauseBack();
		return;
	}

	try {
		for (const s of sessions) {
			fs.rmSync(s.absPath, { recursive: true, force: true });
		}
		logSuccess(`Cleared ${sessions.length} jadibot session(s).`);
	} catch (err) {
		logError(`Failed to clear jadibot sessions: ${err.message}`);
	}

	await pauseBack();
}

export async function sessionManagerMenu() {
	while (true) {
		showBanner();
		sectionHeader("Session Manager");

		const mainInfo = getMainSessionInfo();
		const jadibots = getJadibotSessions();

		statusLine("Install Root", theme.dim(ROOT));
		if (mainInfo.isRemote) {
			statusLine("Main Session", `${theme.primary(mainInfo.dialect)} ${theme.dim(`(${mainInfo.sessionName})`)}`);
		} else {
			const stateLabel = mainInfo.hasCreds ? theme.accent(`Active (${mainInfo.fileCount} files)`) : mainInfo.exists ? theme.warning(`Incomplete (${mainInfo.fileCount} files, no creds.json)`) : theme.muted("Not created yet");
			statusLine("Main Session", stateLabel);
			statusLine("Main Path", theme.dim(mainInfo.absPath));
		}

		statusLine("Jadibot Folder", theme.dim(CLONEBOT_DIR));
		statusLine("Jadibot Count", jadibots.length > 0 ? theme.accent(`${jadibots.length} session(s)`) : theme.muted("0 sessions"));

		console.log("");
		separator();
		console.log("");

		const choices = [
			{
				name: `${theme.warning("🔄")} Reset Main Bot Session   ${theme.dim("— Delete main session to re-pair / fix corrupt")}`,
				value: "reset_main",
			},
			{
				name: `${theme.primary("🤖")} Manage Jadibot Sessions  ${theme.dim(`— (${jadibots.length} saved)`)}`,
				value: "manage_jadibot",
			},
		];

		if (jadibots.length > 0) {
			choices.push({
				name: `${theme.error("🗑")}  Clear All Jadibot        ${theme.dim(`— Remove all ${jadibots.length} clonebot sessions`)}`,
				value: "clear_jadibot",
			});
		}

		choices.push(backChoice("Back to Main Menu"));

		const choice = await select({
			message: "Select an action:",
			choices,
		});

		if (choice === BACK_VALUE) return;

		if (choice === "reset_main") {
			await handleMainSessionReset(mainInfo);
		} else if (choice === "manage_jadibot") {
			await handleManageJadibot(jadibots);
		} else if (choice === "clear_jadibot") {
			await handleClearAllJadibot(jadibots);
		}
	}
}
