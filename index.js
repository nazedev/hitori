import "./settings.js";
import fs from "fs";
import dns from "dns";
import http from "http";
import pino from "pino";
import path from "path";
import chalk from "chalk";
import cron from "node-cron";
import readline from "readline";
import { Readable } from "stream";
import { Boom } from "@hapi/boom";
import NodeCache from "node-cache";
import { fileURLToPath } from "url";
import qrcode from "qrcode-terminal";
import { isNazeMedia } from "naze-api";
import { parsePhoneNumber } from "awesome-phonenumber";
import baileys, { DisconnectReason, fetchLatestWaWebVersion } from "baileys";

import { setupDashboard } from "./src/server.js";
import { useCustomAuthState, createSocketConfig, closeAuthConnections, isAndroidBrowser } from "./src/auth.js";
import { showBanner, logSuccess, logInfo } from "./src/cli/helpers.js";
import { dataBase, cmdDel, checkStatus, checkExpired } from "./src/database.js";
import { GroupParticipantsUpdate, MessagesUpsert, Solving, updateLidMapping } from "./src/message.js";
import { assertInstalled, customDispatcher, compressMessage, decompressMessage, rotateBackups, resolveTimeZone, getUptime, getNazeClient } from "./lib/function.js";

rotateBackups("./backup", 5);

const WAConnection = baileys.default || baileys.makeWASocket || baileys;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isAndroidMode = isAndroidBrowser();
const pairingCode = process.argv.includes("--qr") ? false : process.argv.includes("--pairing-code") ? true : isAndroidMode ? false : Boolean(global.pairing_code);
const rl = readline.createInterface({
	input: process.stdin,
	output: process.stdout,
});
const question = (text) => new Promise((resolve) => rl.question(text, resolve));
const tempDir = path.join(__dirname, "database/temp");
let pairingStarted = false;
let setupServer = null;
let phoneNumber;
let reconnectAttempts = 0;
let reconnectTimeout = null;

if (global.dns_use === "custom") {
	try {
		dns.setServers(["8.8.8.8", "1.1.1.1"]);
		logInfo("Custom DNS Google & Cloudflare initialized.");
	} catch (e) {
		logInfo("Failed to set custom DNS: " + e.message);
	}
}

if (isAndroidMode) {
	logInfo("Android companion mode active (requires QR login on personal WhatsApp accounts).");
}

global.naze = getNazeClient();

global.fetchApi = async (endpoint = "/", data = {}, options = {}) => {
	const apiList = Object.keys(global.APIs || {});
	if (options.api !== undefined && (typeof options.api !== "number" || options.api < 1 || options.api > apiList.length)) {
		throw new Error(`[Fetch Error] Parameter { api: ${options.api} } tidak terdaftar. Harap gunakan angka 1 hingga ${apiList.length}.`);
	}
	const isFullUrl = /^https?:\/\//i.test(endpoint);
	const apiName = typeof options.api === "number" ? apiList[options.api - 1] : options.name;
	const isNazeTarget = !isFullUrl && (!apiName || apiName === "naze" || apiName === global.APIs?.naze);

	if (isNazeTarget) {
		const client = getNazeClient();
		const isForm = Boolean(options.form || data instanceof FormData);
		const method = isForm ? "POST" : (options.method || "GET").toUpperCase();
		const cleanEndpoint = endpoint.startsWith("/") ? endpoint : "/" + endpoint;
		const reqOpts = { method, url: cleanEndpoint, headers: options.headers };
		if (isForm) {
			if (data instanceof FormData) {
				const formObj = {};
				for (const [k, v] of data.entries()) {
					if (Object.prototype.hasOwnProperty.call(formObj, k)) {
						formObj[k] = Array.isArray(formObj[k]) ? [...formObj[k], v] : [formObj[k], v];
					} else {
						formObj[k] = v;
					}
				}
				reqOpts.formData = formObj;
			} else {
				reqOpts.formData = data;
			}
			reqOpts.mediaType = "multipart/form-data";
		} else if (method !== "GET" && method !== "HEAD") {
			reqOpts.body = data;
			reqOpts.mediaType = "application/json";
		} else if (data && Object.keys(data).length > 0) {
			reqOpts.query = data;
		}
		const result = await client.request(reqOpts);
		if (options.stream && (isNazeMedia(result) || Buffer.isBuffer(result) || result instanceof Uint8Array)) {
			const ext = options.ext || (isNazeMedia(result) ? result.extension : "") || "tmp";
			const streamPath = typeof options.stream === "string" ? options.stream : path.join(process.cwd(), "database/temp", `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`);
			if (isNazeMedia(result)) return await result.save(streamPath);
			await fs.promises.mkdir(path.dirname(streamPath), { recursive: true });
			await fs.promises.writeFile(streamPath, result);
			return streamPath;
		}
		if (options.buffer && (isNazeMedia(result) || Buffer.isBuffer(result) || result instanceof Uint8Array)) {
			return Buffer.from(result);
		}
		return result;
	}

	const base = isFullUrl ? "" : apiName ? global.APIs[apiName] || apiName : global.APIs.naze;
	const apikey = base ? global.APIKeys?.[base] || "" : "";
	const isForm = Boolean(options.form || data instanceof FormData);
	const method = isForm ? "POST" : (options.method || "GET").toUpperCase();
	let url = isFullUrl ? endpoint : base.replace(/\/+$/, "") + (endpoint.startsWith("/") ? endpoint : "/" + endpoint);
	let headers = options.headers || { "user-agent": "Mozilla/5.0 (Linux; Android 15)" };
	const hasAuthHeader = Boolean(options.headers?.["Authorization"] || options.headers?.["authorization"]);
	if (apikey && !hasAuthHeader && !headers["x-api-key"]) headers = { ...headers, "x-api-key": apikey };
	let body;
	if (isForm) {
		body = data;
		if (apikey && !hasAuthHeader) headers = { apikey, ...headers };
	} else if (method !== "GET" && method !== "HEAD") {
		body = JSON.stringify({ ...data, ...(apikey && !hasAuthHeader ? { apikey } : {}) });
		headers = { ...headers, "content-type": "application/json" };
	} else {
		const qs = new URLSearchParams({ ...data, ...(apikey && !hasAuthHeader ? { apikey } : {}) }).toString();
		if (qs) url += (url.includes("?") ? "&" : "?") + qs;
	}
	const res = await fetch(url, {
		method,
		headers,
		...(method !== "GET" && method !== "HEAD" ? { body } : {}),
		dispatcher: customDispatcher,
		signal: options.signal || AbortSignal.timeout(options.timeout || 60000),
	});
	if (!res.ok) {
		const errorData = await res.text().catch(() => "");
		const err = new Error(`API Request Failed!\nURL: ${url}\nStatus: ${res.status} ${res.statusText}\nResponse: ${errorData || "No error message provided by server."}`);
		err.status = res.status;
		err.statusCode = res.status;
		err.url = url;
		err.responseText = errorData;
		throw err;
	}
	if (options.stream) {
		let ext = options.ext;
		if (typeof options.stream !== "string" && !ext) {
			const contentDisp = res.headers.get("content-disposition");
			const contentType = res.headers.get("content-type");
			if (contentDisp?.includes("filename=")) ext = contentDisp.match(/filename="?([^"]+)"?/)?.[1]?.split(".").pop();
			if (!ext && contentType) ext = contentType.split("/")[1]?.split(";")[0];
			if (ext === "jpeg") ext = "jpg";
			ext = ext || "tmp";
		}
		const streamPath = typeof options.stream === "string" ? options.stream : path.join(process.cwd(), "database/temp", `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`);
		if (!res.body) throw new Error("Response body is empty");
		await fs.promises.mkdir(path.dirname(streamPath), { recursive: true });
		const writeStream = fs.createWriteStream(streamPath);
		const webStream = Readable.fromWeb(res.body);
		return await new Promise((resolve, reject) => {
			const onStreamError = (err) => {
				try {
					writeStream.destroy();
				} catch {}
				fs.promises.unlink(streamPath).catch(() => {});
				reject(err);
			};
			webStream.on("error", onStreamError);
			writeStream.on("error", onStreamError);
			writeStream.on("finish", () => resolve(streamPath));
			webStream.pipe(writeStream);
		});
	}
	if (options.buffer) return Buffer.from(await res.arrayBuffer());
	const responseType = options.responseType || options.type || "json";
	if (responseType === "json") return await res.json();
	if (responseType === "text") return await res.text();
	return await res.arrayBuffer();
};

let mainPath = global.database.path || global.database.url || "nazedev";
const isUrl = /^(mongodb|mysql|postgres|postgresql)(\+srv)?:\/\//i.test(mainPath);
if (!isUrl) {
	const forbiddenPaths = ["temp", "clonebot", "backup", "node_modules"];
	if (forbiddenPaths.includes(mainPath.trim().toLowerCase())) {
		console.log(chalk.redBright(`[WARNING] The database folder name "${mainPath}" is reserved by the system. Reverting to default directory ("nazedev") to prevent data loss.`));
		mainPath = "nazedev";
	}
}
const options = global.database.options || {};

const getPath = (configOption, defaultLocal) => {
	if (configOption === true) return isUrl ? mainPath : path.join(mainPath, defaultLocal);
	if (configOption === false) return defaultLocal;
	if (typeof configOption === "object" && (configOption.path || configOption.url)) return configOption.path || configOption.url;
	if (typeof configOption === "string") return isUrl ? configOption : path.join(mainPath, configOption);
	if (isUrl && configOption === undefined) return mainPath;
	return isUrl ? mainPath : path.join(mainPath, defaultLocal);
};
const sessionPath = mainPath;
const storePath = getPath(options.store, "baileys_store.json");
const dbPath = getPath(options.database, "database.json");

const storeDB = dataBase(storePath, "store");
const database = dataBase(dbPath, "database");
const msgRetryCounterCache = new NodeCache({
	stdTTL: 60 * 60,
	useClones: false,
});

function cleanTempFolder(maxAgeMs = 15 * 60 * 1000) {
	try {
		if (!fs.existsSync(tempDir)) return;
		const now = Date.now();
		const files = fs.readdirSync(tempDir);
		for (const file of files) {
			const filePath = path.join(tempDir, file);
			try {
				const stats = fs.statSync(filePath);
				if (now - stats.mtimeMs > maxAgeMs) {
					fs.unlinkSync(filePath);
				}
			} catch {}
		}
	} catch {}
}

if (fs.existsSync(tempDir)) {
	try {
		fs.readdirSync(tempDir).forEach((file) => {
			try {
				fs.unlinkSync(path.join(tempDir, file));
			} catch {}
		});
		logSuccess("Temp folder cleared successfully!");
	} catch {}
} else {
	fs.mkdirSync(tempDir, { recursive: true });
}

if (!global._tempCleanupInterval) {
	global._tempCleanupInterval = setInterval(
		() => {
			cleanTempFolder(15 * 60 * 1000);
		},
		15 * 60 * 1000,
	).unref();
}

assertInstalled(process.platform === "win32" ? "where ffmpeg" : "command -v ffmpeg", "FFmpeg", 0);
logSuccess("All external dependencies are satisfied");

if (!process.env.HITORI_CLI_BANNER) showBanner();

async function startNazeBot() {
	try {
		if (!global._dbInitialized) {
			const loadData = await database.read();
			const storeLoadData = await storeDB.read();
			global.db = {
				hit: {},
				set: {},
				cmd: {},
				store: {},
				users: {},
				game: {},
				groups: {},
				database: {},
				premium: [],
				sewa: [],
				...(loadData || {}),
			};
			if (!loadData || Object.keys(loadData).length === 0) {
				await database.write(global.db);
			}
			global.store = {
				contacts: {},
				presences: {},
				messages: {},
				groupMetadata: {},
				...(storeLoadData || {}),
			};
			if (!storeLoadData || Object.keys(storeLoadData).length === 0) {
				await storeDB.write(global.store);
			}
			if (global.store.groupMetadata) {
				for (const g of Object.values(global.store.groupMetadata)) {
					updateLidMapping(g);
				}
			}
			if (global.store.contacts) {
				for (const c of Object.values(global.store.contacts)) {
					updateLidMapping(c);
				}
			}
			if (global.store.messages) {
				const maxChats = global.maxStoreChats || 200;
				const maxPerChat = global.chatLength || 200;
				const jids = Object.keys(global.store.messages);
				if (jids.length > maxChats) {
					const toRemove = jids.slice(0, jids.length - maxChats);
					for (const jid of toRemove) {
						delete global.store.messages[jid];
					}
				}
				for (const jid in global.store.messages) {
					if (Array.isArray(global.store.messages[jid]?.array)) {
						if (global.store.messages[jid].array.length > maxPerChat) {
							global.store.messages[jid].array = global.store.messages[jid].array.slice(-maxPerChat);
						}
						global.store.messages[jid].array = global.store.messages[jid].array.map((m) => decompressMessage(m)).filter(Boolean);
						global.store.messages[jid].keyId = new Set(global.store.messages[jid].array.map((m) => m?.key?.id).filter(Boolean));
						global.store.messages[jid].byId = new Map();
						for (const item of global.store.messages[jid].array) {
							if (item?.key?.id) global.store.messages[jid].byId.set(item.key.id, item);
						}
					}
				}
				global.store._chatAccessOrder = new Set(Object.keys(global.store.messages));
			}
			global._dbInitialized = true;
		}

		global.loadMessage = function (remoteJid, id) {
			const chatStore = global.store?.messages?.[remoteJid];
			if (!chatStore) return null;
			if (chatStore.byId instanceof Map && chatStore.byId.has(id)) {
				return decompressMessage(chatStore.byId.get(id));
			}
			const messages = chatStore.array;
			if (!Array.isArray(messages)) return null;
			for (let i = messages.length - 1; i >= 0; i--) {
				const raw = messages[i];
				if (raw?.key?.id === id) return raw;
				const msgObj = decompressMessage(raw);
				if (msgObj?.key?.id === id) return msgObj;
			}
			return null;
		};
		if (global.store) global.store.loadMessage = global.loadMessage;

		if (!global._gcInterval) {
			global._gcInterval = setInterval(
				() => {
					if (typeof global.gc === "function") {
						global.gc();
					}
				},
				5 * 60 * 1000,
			);
		}

		if (!global._dbInterval) {
			global._dbInterval = setInterval(
				async () => {
					if (global.db?.game) {
						const nowMs = Date.now();
						const maxIdleMs = 60 * 60 * 1000;
						for (const gameBucket of Object.values(global.db.game)) {
							if (!gameBucket || typeof gameBucket !== "object") continue;
							for (const [roomKey, roomVal] of Object.entries(gameBucket)) {
								if (!roomVal || typeof roomVal !== "object") continue;
								const ts = roomVal.lastMove || roomVal.updatedAt || roomVal.createdAt || roomVal.time || 0;
								if (typeof ts === "number" && ts > 0 && nowMs - ts > maxIdleMs) {
									delete gameBucket[roomKey];
								}
							}
						}
					}
					if (global.db) await database.write(global.db, { debounce: true, delay: 2000, maxWait: 10000 });
					if (global.store) await storeDB.write(global.store, { debounce: true, delay: 2000, maxWait: 10000 });
				},
				5 * 60 * 1000,
			);
		}
	} catch (e) {
		console.log(e);
		process.exit(1);
	}

	const level = pino({ level: "silent" });
	const { version } = await fetchLatestWaWebVersion();
	if (pairingCode && !phoneNumber && !isUrl && !fs.existsSync(path.join(sessionPath, "creds.json"))) {
		fs.rmSync(sessionPath, { recursive: true, force: true });
	}
	const { state, saveCreds } = await useCustomAuthState(sessionPath);
	if (pairingCode && !phoneNumber && !state?.creds?.registered) {
		async function getPhoneNumber() {
			phoneNumber = global.number_bot ? global.number_bot : process.env.BOT_NUMBER || (await question("Please type your WhatsApp number : "));
			phoneNumber = phoneNumber.replace(/[^0-9]/g, "");
			if (!parsePhoneNumber("+" + phoneNumber).valid && phoneNumber.length < 6) {
				console.log(chalk.bgBlack(chalk.redBright("Start with your Country WhatsApp code") + chalk.whiteBright(",") + chalk.greenBright(" Example : 62xxx")));
				await getPhoneNumber();
			}
		}
		await getPhoneNumber();
		console.log("Phone number captured. Waiting for Connection...\n" + chalk.blueBright("Estimated time: around 2 ~ 5 minutes"));
	}
	const getMessage = async (key) => {
		if (global.store) {
			const msg = await global.loadMessage(key.remoteJid, key.id);
			return msg?.message || undefined;
		}
		return undefined;
	};

	const sock = WAConnection(
		createSocketConfig({
			version,
			logger: level,
			state,
			msgRetryCounterCache,
			getMessage,
			stores: [global.store],
		}),
	);

	global.sock = sock;
	await Solving(sock, global.store, sessionPath);

	global.nodeMap = global.nodeMap || new Map();
	const NODE_MAP_TTL = 60 * 1000;
	if (!global._nodeMapInterval) {
		global._nodeMapInterval = setInterval(() => {
			const now = Date.now();
			for (const [id, node] of global.nodeMap) {
				if (now - (node?._ts || 0) > NODE_MAP_TTL) {
					global.nodeMap.delete(id);
				}
			}
		}, 30 * 1000).unref();
	}

	if (sock.ws) {
		sock.ws.on("CB:message", (node) => {
			if (node?.attrs?.id) {
				global.nodeMap.set(node.attrs.id, {
					...node,
					content: Array.isArray(node.content) ? node.content.filter((v) => v?.tag !== "enc") : node.content,
					_ts: Date.now(),
				});
				if (global.nodeMap.size > 2000) {
					const oldestKey = global.nodeMap.keys().next().value;
					if (oldestKey) global.nodeMap.delete(oldestKey);
				}
			}
		});
		sock.ws.on("CB:status", async (node) => {
			try {
				if (typeof sock.sendMessageAck === "function") {
					await sock.sendMessageAck(node).catch(() => {});
				} else if (node?.attrs?.id) {
					await sock
						.sendNode?.({
							tag: "ack",
							attrs: {
								id: node.attrs.id,
								to: node.attrs.from || "status@broadcast",
								class: "status",
								type: node.attrs.type || "media",
								...(node.attrs.participant ? { participant: node.attrs.participant } : {}),
							},
						})
						.catch(() => {});
				}
			} catch {}
		});
	}

	let isSocketOpen = false;
	let lastInboundAt = Date.now();

	const triggerSoftReconnect = (label, delayMs = 3000) => {
		isSocketOpen = false;
		if (global._deafWatchdogInterval) {
			clearInterval(global._deafWatchdogInterval);
			global._deafWatchdogInterval = null;
		}
		if (global._dbPresence) {
			clearInterval(global._dbPresence);
			global._dbPresence = null;
		}
		if (reconnectTimeout) clearTimeout(reconnectTimeout);
		try {
			sock?.ev?.removeAllListeners?.();
		} catch {}
		try {
			sock?.ws?.removeAllListeners?.();
		} catch {}
		try {
			sock?.end?.();
		} catch {}
		if (global.db) database.write(global.db, { debounce: true, delay: 500, maxWait: 2000 }).catch(() => {});
		console.log(chalk.yellow(label));
		reconnectTimeout = setTimeout(() => {
			startNazeBot();
		}, delayMs);
	};

	sock.ev.on("creds.update", saveCreds);

	sock.ev.on("connection.update", async (update) => {
		const { qr, connection, lastDisconnect, isNewLogin, receivedPendingNotifications } = update;
		if ((connection === "connecting" || !!qr) && pairingCode && phoneNumber && !sock.authState.creds.registered && !pairingStarted) {
			pairingStarted = true;
			setTimeout(async () => {
				try {
					console.log("Requesting Pairing Code...");
					const randomPart = Math.random().toString(36).substring(2, 6).toUpperCase();
					let code = await sock.requestPairingCode(phoneNumber, "NAZE" + randomPart);
					code = code?.match(/.{1,4}/g)?.join("-") || code;
					console.log(chalk.blue("Your Pairing Code :"), chalk.green(code), "\n", chalk.yellow("Expires in 15 second"));
				} catch (err) {
					console.log(chalk.redBright("[ERROR] Failed to retrieve the Pairing Code:"), err.message);
					pairingStarted = false;
				}
			}, 3000);
		}
		if (connection === "close") {
			isSocketOpen = false;
			pairingStarted = false;
			if (global._deafWatchdogInterval) {
				clearInterval(global._deafWatchdogInterval);
				global._deafWatchdogInterval = null;
			}
			const reason = new Boom(lastDisconnect?.error)?.output.statusCode;

			const reconnect = () => {
				const delay = Math.min(30000, 3000 * Math.pow(1.5, reconnectAttempts)) + Math.floor(Math.random() * 1000);
				reconnectAttempts++;
				triggerSoftReconnect(`[RECONNECT] Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${reconnectAttempts})...`, delay);
			};

			if (reason === DisconnectReason.connectionLost) {
				console.log("Connection to Server Lost, Attempting to Reconnect...");
				reconnect();
			} else if (reason === DisconnectReason.connectionClosed) {
				console.log("Connection closed, Attempting to Reconnect...");
				reconnect();
			} else if (reason === DisconnectReason.restartRequired) {
				console.log("Restart Required...");
				reconnect();
			} else if (reason === DisconnectReason.timedOut) {
				console.log("Connection Timed Out, Attempting to Reconnect...");
				reconnect();
			} else if (reason === DisconnectReason.badSession) {
				console.log("Delete Session and Scan again...");
				if (reconnectAttempts < 3) {
					reconnect();
				} else {
					process.exit(1);
				}
			} else if (reason === DisconnectReason.connectionReplaced) {
				console.log("Close current Session first...");
			} else if (reason === DisconnectReason.loggedOut) {
				console.log("Scan again and Run...");
				if (!isUrl) fs.rmSync(sessionPath, { recursive: true, force: true });
				process.exit(0);
			} else if (reason === DisconnectReason.forbidden) {
				console.log("Connection Failure, Scan again and Run...");
				if (!isUrl) fs.rmSync(sessionPath, { recursive: true, force: true });
				process.exit(1);
			} else if (reason === DisconnectReason.multideviceMismatch) {
				console.log("Scan again...");
				if (!isUrl) fs.rmSync(sessionPath, { recursive: true, force: true });
				process.exit(0);
			} else {
				console.log(chalk.yellow(`[DISCONNECT] Unexpected disconnect (code: ${reason || "unknown"}), attempting auto-recovery...`));
				reconnect();
			}
		}
		if (connection == "open") {
			isSocketOpen = true;
			lastInboundAt = Date.now();
			reconnectAttempts = 0;
			if (reconnectTimeout) {
				clearTimeout(reconnectTimeout);
				reconnectTimeout = null;
			}
			console.log("Connected to : " + JSON.stringify(sock.user, null, 2));
			if (sock.user?.lid && sock.user?.id) {
				updateLidMapping({ lid: sock.user.lid, pn: sock.user.id });
			}
			sock.groupFetchAllParticipating?.()
				.then((groups) => {
					if (!groups || !global.store) return;
					global.store.groupMetadata ??= {};
					for (const [jid, meta] of Object.entries(groups)) {
						const prevLabels = global.store.groupMetadata[jid]?.memberLabels;
						global.store.groupMetadata[jid] = prevLabels ? { ...meta, memberLabels: prevLabels } : meta;
						updateLidMapping(meta);
					}
				})
				.catch(() => {});
			let botNumber = await sock.decodeJid(sock.user.id);
			if (typeof global.db?.set?.[botNumber]?.public === "boolean") {
				sock.public = global.db.set[botNumber].public;
			}
			global._dashboardRegister?.();
			if (global.db?.set?.[botNumber] && !global.db?.set?.[botNumber]?.join) {
				if (global.my.ch.length > 0 && global.my.ch.includes("@newsletter")) {
					if (global.my.ch) await sock.newsletterMsg(global.my.ch, { type: "follow" }).catch((e) => {});
					global.db.set[botNumber].join = true;
				}
			}
			if (global?.db?.premium) checkExpired(global.db.premium);
			if (global?.db?.sewa && sock?.user?.id) checkExpired(global.db.sewa, sock);
			if (global._dbPresence) clearInterval(global._dbPresence);
			global._dbPresence = setInterval(
				async () => {
					if (sock?.user?.id) await sock.sendPresenceUpdate("available", sock.decodeJid(sock.user.id)).catch((e) => {});
				},
				60 * 60 * 1000,
			);
			if (global._deafWatchdogInterval) clearInterval(global._deafWatchdogInterval);
			global._deafWatchdogInterval = setInterval(
				async () => {
					if (!isSocketOpen || reconnectTimeout) return;
					const wsDead = sock?.ws?.isOpen === false || (typeof sock?.ws?.readyState === "number" && sock.ws.readyState > 1);
					if (wsDead) {
						triggerSoftReconnect("[WATCHDOG] WebSocket closed silently, reconnecting...");
						return;
					}
					const idleMs = Date.now() - lastInboundAt;
					if (idleMs >= 45 * 60 * 1000) {
						triggerSoftReconnect("[WATCHDOG] No incoming messages for 45m (deaf-session check), refreshing socket...");
						return;
					}
					if (idleMs >= 15 * 60 * 1000 && sock?.user?.id) {
						try {
							await Promise.race([sock.sendPresenceUpdate("available", sock.decodeJid(sock.user.id)), new Promise((_, reject) => setTimeout(() => reject(new Error("Watchdog ping timeout")), 15000))]);
						} catch {
							triggerSoftReconnect("[WATCHDOG] Socket health check timed out, reconnecting...");
						}
					}
				},
				5 * 60 * 1000,
			);
		}
		if (qr) {
			if (!pairingCode) qrcode.generate(qr, { small: true });
		}
		if (isNewLogin) console.log(chalk.green("[INFO] New device login detected..."));
		if (receivedPendingNotifications == "true") {
			console.log(chalk.green("[INFO] Please wait About 1 Minute..."));
			sock.ev.flush();
		}
	});

	sock.ev.on("call", async (call) => {
		let botNumber = await sock.decodeJid(sock.user.id);
		if (global.db?.set?.[botNumber]?.anticall) {
			for (let id of call) {
				if (id.status === "offer") {
					let msg = await sock.sendMessage(id.from, {
						text: `Saat Ini, Kami Tidak Dapat Menerima Panggilan ${id.isVideo ? "Video" : "Suara"}.\nJika @${id.from.split("@")[0]} Memerlukan Bantuan, Silakan Hubungi Owner :)`,
						mentions: [id.from],
					});
					await sock.sendContact(id.from, global.owner, msg);
					await sock.rejectCall(id.id, id.from);
				}
			}
		}
	});

	sock.ev.on("messages.upsert", async (message) => {
		lastInboundAt = Date.now();
		await MessagesUpsert(sock, message, global.store);
	});

	sock.ev.on("group-participants.update", async (update) => {
		await GroupParticipantsUpdate(sock, update, global.store);
	});
	sock.ev.on("groups.upsert", (groups) => {
		for (const n of groups) {
			if (global.store?.groupMetadata) {
				if (global.store.groupMetadata[n.id]) {
					Object.assign(global.store.groupMetadata[n.id], n);
				} else global.store.groupMetadata[n.id] = n;
			}
			updateLidMapping(n);
		}
	});

	sock.ev.on("groups.update", (update) => {
		for (const n of update) {
			if (global.store?.groupMetadata?.[n.id]) {
				Object.assign(global.store.groupMetadata[n.id], n);
			}
			updateLidMapping(n);
		}
	});

	sock.ev.on("lid-mapping.update", (update) => {
		updateLidMapping(update);
	});

	sock.ev.on("contacts.upsert", (contacts) => {
		for (const contact of contacts) {
			if (global.store?.contacts) global.store.contacts[contact.id] = Object.assign(global.store.contacts[contact.id] || {}, contact);
			updateLidMapping(contact);
		}
		if (global.store?.contacts && Object.keys(global.store.contacts).length > 5000) {
			Object.keys(global.store.contacts)
				.slice(0, 500)
				.forEach((k) => delete global.store.contacts[k]);
		}
	});

	sock.ev.on("contacts.update", (contacts) => {
		for (const contact of contacts) {
			if (global.store?.contacts) global.store.contacts[contact.id] = Object.assign(global.store.contacts[contact.id] || {}, contact);
			updateLidMapping(contact);
		}
		if (global.store?.contacts && Object.keys(global.store.contacts).length > 5000) {
			Object.keys(global.store.contacts)
				.slice(0, 500)
				.forEach((k) => delete global.store.contacts[k]);
		}
	});

	sock.ev.on("presence.update", (update) => {
		const { id, presences } = update;
		global.store.presences[id] = global.store.presences?.[id] || {};
		for (const jid in presences) {
			presences[jid].timestamp = Date.now();
		}
		Object.assign(global.store.presences[id], presences);
		if (global.store?.presences && Object.keys(global.store.presences).length > 500) {
			Object.keys(global.store.presences)
				.slice(0, 50)
				.forEach((k) => delete global.store.presences[k]);
		}
	});

	if (!global._cronScheduled) {
		global._cronScheduled = true;
		cron.schedule(
			"00 00 * * *",
			async () => {
				cmdDel(global.db.hit);
				console.log(chalk.cyan("[INFO] Reseted Limit Users"));
				const activeSock = global.sock || sock;
				let user = Object.keys(global.db.users);
				let botNumber = activeSock.user?.id ? await activeSock.decodeJid(activeSock.user.id) : "";
				for (let jid of user) {
					const u = global.db.users[jid];
					if (!u) continue;
					const limitUser = u.vip ? global.limit.vip : checkStatus(jid, global.db.premium) ? global.limit.premium : global.limit.free;
					if (u.limit < limitUser) u.limit = limitUser;
				}
				rotateBackups("./backup", 5);
				if (global.db?.set?.[botNumber]?.autobackup) {
					let datanya = path.resolve(dbPath);
					if (/^(mongodb|mysql|postgres)/i.test(dbPath)) {
						datanya = "./database/backup_database.json";
						await fs.promises.writeFile(datanya, JSON.stringify(global.db, null, 2), "utf-8");
					} else if (global.db) {
						await database.write(global.db).catch(() => {});
					}
					if (fs.existsSync(datanya)) {
						const backupBuffer = await fs.promises.readFile(datanya);
						for (let o of global.owner) {
							const ownerJid = o.includes("@") ? o : `${o}@s.whatsapp.net`;
							try {
								await activeSock.sendMessage(ownerJid, {
									document: backupBuffer,
									mimetype: "application/json",
									fileName: new Date().toISOString().replace(/[:.]/g, "-") + "_database.json",
								});
								console.log(chalk.cyanBright(`[AUTO BACKUP] Backup success send to ${ownerJid}`));
								await new Promise((r) => setTimeout(r, 2000 + Math.floor(Math.random() * 1500)));
							} catch (error) {
								console.error(chalk.cyanBright(`[AUTO BACKUP] Failed to Sending Backup ${ownerJid}:`, error));
							}
						}
					}
				}
			},
			{
				scheduled: true,
				timezone: resolveTimeZone(global.timezone),
			},
		);
	}

	if (!global.intervalSholat) global.intervalSholat = null;
	if (!global.waktusholat) global.waktusholat = {};
	if (global.intervalSholat) clearInterval(global.intervalSholat);
	if (global._sholatTimeout) clearTimeout(global._sholatTimeout);
	const now = new Date();
	const msUntilNext = 60000 - (now.getSeconds() * 1000 + now.getMilliseconds());
	global._sholatTimeout = setTimeout(() => {
		global.intervalSholat = setInterval(async () => {
			const sekarang = new Date();
			const safeTz = resolveTimeZone(global.timezone);
			const jamSholat = sekarang.toLocaleTimeString("en-GB", { timeZone: safeTz, hour: "2-digit", minute: "2-digit" });
			const hariIni = sekarang.toLocaleDateString("en-CA", { timeZone: safeTz });
			const currentSock = global.sock || sock;
			for (const [sholat, waktu] of Object.entries(global.jadwalSholat)) {
				if (jamSholat === waktu && global.waktusholat[sholat] !== hariIni) {
					global.waktusholat[sholat] = hariIni;
					for (const [idnya, settings] of Object.entries(global.db?.groups || {})) {
						if (settings?.waktusholat) {
							await currentSock
								.sendMessage(
									idnya,
									{
										text: `Waktu *${sholat}* telah tiba, ambilah air wudhu dan segeralah shalat🙂.\n\n*${waktu.slice(0, 5)}*\n_untuk wilayah ${global.timezone} dan sekitarnya._`,
									},
									{
										ephemeralExpiration: global.store?.messages?.[idnya]?.array?.slice(-1)[0]?.metadata?.ephemeralDuration || 0,
									},
								)
								.catch((e) => {});
						}
					}
				}
			}
		}, 60000);
	}, msUntilNext);

	if (!setupServer && database && sock) {
		setupServer = await setupDashboard(database, storeDB, sock);
	}

	return sock;
}

if (process.env.PORT && !global._healthServer) {
	const healthPort = Number(process.env.PORT);
	if (Number.isInteger(healthPort) && healthPort > 0) {
		const healthServer = http.createServer((req, res) => {
			if (req.url === "/" || req.url === "/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "ok", uptime: Math.floor(getUptime()) }));
			} else {
				res.writeHead(404);
				res.end("Not Found");
			}
		});
		healthServer.on("error", () => {});
		healthServer.listen(healthPort, "0.0.0.0", () => {
			logInfo(`Health-check server listening on port ${healthPort}`);
		});
		healthServer.unref();
		global._healthServer = healthServer;
	}
}

startNazeBot();

let isCleaningUp = false;
const cleanup = async (signal) => {
	if (isCleaningUp) return;
	isCleaningUp = true;
	const forceExit = setTimeout(() => process.exit(0), 10000);
	forceExit.unref?.();
	console.log(chalk.greenBright(`[SYSTEM] Received ${signal}. Menyimpan database...`));
	try {
		if (global._healthServer) global._healthServer.close();
		if (global.db) await database.write(global.db, { immediate: true });
		if (global.store) await storeDB.write(global.store, { immediate: true });
		await database.close?.();
		await storeDB.close?.();
		await closeAuthConnections();
	} catch (e) {
		console.error(chalk.redBright(`[SYSTEM] Failed to write database during cleanup:`, e));
	}
	clearTimeout(forceExit);
	process.exit(0);
};

process.on("uncaughtException", function (err) {
	console.error(chalk.redBright("[UNCAUGHT EXCEPTION]"), err);
});

process.on("unhandledRejection", function (err) {
	console.error(chalk.redBright("[UNHANDLED REJECTION]"), err);
});

process.on("SIGINT", () => {
	cleanup("SIGINT").catch(() => process.exit(1));
});
process.on("SIGTERM", () => {
	cleanup("SIGTERM").catch(() => process.exit(1));
});
process.on("message", (msg) => {
	if (msg === "shutdown") cleanup("IPC_SHUTDOWN").catch(() => process.exit(1));
});
