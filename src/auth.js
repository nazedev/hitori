import fs from "fs";
import path from "path";
import crypto from "node:crypto";
import { initAuthCreds, BufferJSON, proto, Browsers, makeCacheableSignalKeyStore } from "baileys";

const isSslEnabled = (url) => {
	const opt = global?.database?.options;
	if (opt?.ssl === true) return true;
	if (typeof opt?.auth === "object" && opt?.auth?.ssl === true) return true;
	return typeof url === "string" && (/tidbcloud|psdb|planetscale|supabase|neon|heroku|render|azure|rds\.amazonaws|cloud|aiven/i.test(url) || /ssl=true|tls=true|sslmode=require/i.test(url));
};

const detectDialect = (sessionPath) => {
	if (/^mongodb(\+srv)?:\/\//i.test(sessionPath)) return "mongodb";
	if (/^mysql:\/\//i.test(sessionPath)) return "mysql";
	if (/^postgres(ql)?:\/\//i.test(sessionPath)) return "postgres";
	return "local";
};

const getSessionName = (sessionPath) => "nazedev_" + crypto.createHash("md5").update(String(sessionPath)).digest("hex").slice(0, 8);

const _authBackends = new Map();
const _authBackendPending = new Map();
const _sanitizedFolders = new Set();

const getAuthBackend = async (sessionPath) => {
	const dialect = detectDialect(sessionPath);
	if (dialect === "local") return null;
	const cacheKey = `${dialect}|${sessionPath}`;
	const existing = _authBackends.get(cacheKey);
	if (existing && (!existing.isAlive || existing.isAlive())) return existing;
	if (existing) {
		_authBackends.delete(cacheKey);
		existing.close?.();
	}
	if (_authBackendPending.has(cacheKey)) return _authBackendPending.get(cacheKey);

	const initPromise = (async () => {
		const useSsl = isSslEnabled(sessionPath);
		if (dialect === "mongodb") {
			let mongoose;
			try {
				const mod = await import("mongoose");
				mongoose = mod.default || mod;
			} catch {
				throw new Error("The 'mongoose' module is not installed! Please run: npm install mongoose");
			}
			const mongoConn = await mongoose
				.createConnection(sessionPath, {
					serverSelectionTimeoutMS: 5000,
					socketTimeoutMS: 30000,
					maxPoolSize: 10,
					...(useSsl ? { ssl: true, tls: true, tlsAllowInvalidCertificates: false } : {}),
				})
				.asPromise();
			mongoConn.on("error", () => {});
			const schema = new mongoose.Schema({
				identifier: { type: String, required: true },
				session: { type: String, required: true },
				value: { type: String, required: true },
			});
			schema.index({ session: 1, identifier: 1 }, { unique: true });
			const AuthModel = mongoConn.models.BaileysAuth || mongoConn.model("BaileysAuth", schema);
			const backend = {
				dialect,
				isAlive: () => mongoConn.readyState === 1 || mongoConn.readyState === 2,
				storeData: async (sessionName, data, identifier) => {
					const value = JSON.stringify(data, BufferJSON.replacer);
					await AuthModel.updateOne({ session: sessionName, identifier }, { $set: { session: sessionName, identifier, value } }, { upsert: true });
				},
				storeBatch: async (sessionName, entries) => {
					if (!entries.length) return;
					const ops = entries.map(([identifier, data]) => {
						const value = JSON.stringify(data, BufferJSON.replacer);
						return { updateOne: { filter: { session: sessionName, identifier }, update: { $set: { session: sessionName, identifier, value } }, upsert: true } };
					});
					await AuthModel.bulkWrite(ops, { ordered: false });
				},
				readData: async (sessionName, identifier) => {
					const doc = await AuthModel.findOne({ session: sessionName, identifier }).lean();
					return doc ? JSON.parse(doc.value, BufferJSON.reviver) : null;
				},
				removeData: async (sessionName, identifier) => {
					await AuthModel.deleteOne({ session: sessionName, identifier });
				},
				fetchLidDocs: async (sessionName) => AuthModel.find({ session: sessionName, identifier: /^lid-mapping-/ }).lean().exec(),
				close: () => mongoConn.close().catch(() => {}),
			};
			_authBackends.set(cacheKey, backend);
			return backend;
		}

		if (dialect === "mysql") {
			let mysql;
			try {
				mysql = await import("mysql2/promise");
			} catch {
				throw new Error("The 'mysql2' module is not installed! Please run: npm install mysql2");
			}
			const poolConfig =
				typeof sessionPath === "string"
					? {
							uri: sessionPath,
							connectTimeout: 5000,
							connectionLimit: 10,
							waitForConnections: true,
							enableKeepAlive: true,
							keepAliveInitialDelay: 10000,
							...(useSsl ? { ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true } } : {}),
						}
					: sessionPath;
			const pool = mysql.createPool(poolConfig);
			try {
				await pool.execute(`
					CREATE TABLE IF NOT EXISTS \`baileys_auth\` (
						session VARCHAR(40) NOT NULL,
						identifier VARCHAR(100) NOT NULL,
						value MEDIUMTEXT DEFAULT NULL,
						UNIQUE KEY idx_unique (session, identifier)
					);
				`);
			} catch (err) {
				await pool.end().catch(() => {});
				throw err;
			}
			const upsertSql = "INSERT INTO `baileys_auth` (session, identifier, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = ?";
			const backend = {
				dialect,
				storeData: async (sessionName, data, identifier) => {
					const value = JSON.stringify(data, BufferJSON.replacer);
					await pool.execute(upsertSql, [sessionName, identifier, value, value]);
				},
				storeBatch: async (sessionName, entries) => {
					for (const [identifier, data] of entries) {
						const value = JSON.stringify(data, BufferJSON.replacer);
						await pool.execute(upsertSql, [sessionName, identifier, value, value]);
					}
				},
				readData: async (sessionName, identifier) => {
					const [rows] = await pool.execute("SELECT value FROM `baileys_auth` WHERE session = ? AND identifier = ?", [sessionName, identifier]);
					return rows.length > 0 ? JSON.parse(rows[0].value, BufferJSON.reviver) : null;
				},
				removeData: async (sessionName, identifier) => {
					await pool.execute("DELETE FROM `baileys_auth` WHERE session = ? AND identifier = ?", [sessionName, identifier]);
				},
				fetchLidDocs: async (sessionName) => {
					const [rows] = await pool.execute("SELECT identifier, value FROM `baileys_auth` WHERE session = ? AND identifier LIKE 'lid-mapping-%'", [sessionName]);
					return rows;
				},
				close: () => pool.end().catch(() => {}),
			};
			_authBackends.set(cacheKey, backend);
			return backend;
		}

		let Pool;
		try {
			const pg = await import("pg");
			Pool = pg.Pool;
		} catch {
			throw new Error("The 'pg' module is not installed! Please run: npm install pg");
		}
		const cleanUrl = typeof sessionPath === "string" ? sessionPath.replace(/([?&])sslmode=[^&]+(&|$)/i, "$1").replace(/[?&]$/, "") : sessionPath;
		const pool = new Pool({
			connectionString: cleanUrl,
			connectionTimeoutMillis: 5000,
			idleTimeoutMillis: 30000,
			query_timeout: 30000,
			max: 10,
			...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
		});
		pool.on("error", () => {});
		try {
			await pool.query("SELECT 1");
			await pool.query(`
				CREATE TABLE IF NOT EXISTS baileys_auth (
					session VARCHAR(40) NOT NULL,
					identifier VARCHAR(100) NOT NULL,
					value TEXT DEFAULT NULL,
					UNIQUE (session, identifier)
				);
			`);
		} catch (err) {
			await pool.end().catch(() => {});
			throw err;
		}
		const upsertSql = "INSERT INTO baileys_auth (session, identifier, value) VALUES ($1, $2, $3) ON CONFLICT (session, identifier) DO UPDATE SET value = $3";
		const backend = {
			dialect,
			storeData: async (sessionName, data, identifier) => {
				const value = JSON.stringify(data, BufferJSON.replacer);
				await pool.query(upsertSql, [sessionName, identifier, value]);
			},
			storeBatch: async (sessionName, entries) => {
				for (const [identifier, data] of entries) {
					const value = JSON.stringify(data, BufferJSON.replacer);
					await pool.query(upsertSql, [sessionName, identifier, value]);
				}
			},
			readData: async (sessionName, identifier) => {
				const res = await pool.query("SELECT value FROM baileys_auth WHERE session = $1 AND identifier = $2", [sessionName, identifier]);
				return res.rows.length > 0 ? JSON.parse(res.rows[0].value, BufferJSON.reviver) : null;
			},
			removeData: async (sessionName, identifier) => {
				await pool.query("DELETE FROM baileys_auth WHERE session = $1 AND identifier = $2", [sessionName, identifier]);
			},
			fetchLidDocs: async (sessionName) => {
				const res = await pool.query("SELECT identifier, value FROM baileys_auth WHERE session = $1 AND identifier LIKE 'lid-mapping-%'", [sessionName]);
				return res.rows;
			},
			close: () => pool.end().catch(() => {}),
		};
		_authBackends.set(cacheKey, backend);
		return backend;
	})().finally(() => _authBackendPending.delete(cacheKey));

	_authBackendPending.set(cacheKey, initPromise);
	return initPromise;
};

export const closeAuthConnections = async () => {
	const backends = [..._authBackends.values()];
	_authBackends.clear();
	await Promise.all(backends.map((b) => b.close?.().catch(() => {})));
};

const sanitizeLocalLidMappings = async (folder) => {
	const resolved = path.resolve(folder);
	if (_sanitizedFolders.has(resolved)) return;
	_sanitizedFolders.add(resolved);
	try {
		const files = await fs.promises.readdir(folder);
		for (const f of files) {
			if (!f.startsWith("lid-mapping-") || !f.endsWith(".json")) continue;
			const fullPath = path.join(folder, f);
			try {
				const raw = await fs.promises.readFile(fullPath, "utf-8");
				if (!raw.includes("@")) continue;
				const parsed = JSON.parse(raw);
				if (typeof parsed === "string" && parsed.includes("@")) {
					const clean = parsed.split("@")[0].replace(/[^0-9]/g, "");
					if (clean) await fs.promises.writeFile(fullPath, JSON.stringify(clean), "utf-8");
				}
			} catch {}
		}
	} catch {}
};

export const useCustomAuthState = async (sessionPath) => {
	const dialect = detectDialect(sessionPath);
	if (dialect === "local") {
		const folder = sessionPath === "database.json" || !sessionPath ? "nazedev" : sessionPath;
		await sanitizeLocalLidMappings(folder);
		const { useMultiFileAuthState } = await import("baileys");
		return await useMultiFileAuthState(folder);
	}

	const sessionName = getSessionName(sessionPath);
	const backend = await getAuthBackend(sessionPath);
	const creds = (await backend.readData(sessionName, "creds")) || initAuthCreds();
	const keyCache = new Map();
	let writeQueue = Promise.resolve();
	const MAX_CACHE_SIZE = global?.database?.options?.maxCacheSize || 10000;

	const cacheGet = (key) => {
		if (!keyCache.has(key)) return undefined;
		const val = keyCache.get(key);
		keyCache.delete(key);
		keyCache.set(key, val);
		return val;
	};

	const cacheSet = (key, value) => {
		if (keyCache.has(key)) keyCache.delete(key);
		keyCache.set(key, value);
		if (keyCache.size > MAX_CACHE_SIZE) {
			const oldest = keyCache.keys().next().value;
			if (oldest) keyCache.delete(oldest);
		}
	};

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					const data = {};
					await Promise.all(
						ids.map(async (id) => {
							const key = `${type}-${id}`;
							let value = cacheGet(key);
							if (value === undefined) {
								value = await backend.readData(sessionName, key);
								if (type === "lid-mapping" && typeof value === "string" && value.includes("@")) {
									const clean = value.split("@")[0].replace(/[^0-9]/g, "");
									if (clean) {
										value = clean;
										writeQueue = writeQueue.then(() => backend.storeData(sessionName, clean, key)).catch(() => {});
									}
								}
								if (value) cacheSet(key, value);
							}
							if (type === "app-state-sync-key" && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value);
							}
							data[id] = value;
						}),
					);
					return data;
				},
				set: async (data) => {
					const tasks = [];
					for (const category in data) {
						for (const id in data[category]) {
							const value = data[category][id];
							const key = `${category}-${id}`;
							if (value) {
								cacheSet(key, value);
								tasks.push(() => backend.storeData(sessionName, value, key));
							} else {
								keyCache.delete(key);
								tasks.push(() => backend.removeData(sessionName, key));
							}
						}
					}
					for (const task of tasks) {
						writeQueue = writeQueue.then(task).catch(() => {});
					}
					await writeQueue;
				},
			},
		},
		saveCreds: () => {
			writeQueue = writeQueue.then(() => backend.storeData(sessionName, creds, "creds")).catch(() => {});
			return writeQueue;
		},
	};
};

export const fetchSessionLidMappings = async (sessionPath) => {
	const pairs = [];
	try {
		if (!sessionPath || detectDialect(sessionPath) === "local") return pairs;
		const sessionName = getSessionName(sessionPath);
		const backend = await getAuthBackend(sessionPath);
		const rows = await backend.fetchLidDocs(sessionName);
		const dirtyEntries = [];
		for (const row of rows) {
			try {
				let val = JSON.parse(row.value, BufferJSON.reviver);
				if (typeof val === "string" && val.includes("@")) {
					const clean = val.split("@")[0].replace(/[^0-9]/g, "");
					if (clean) {
						val = clean;
						dirtyEntries.push([row.identifier, clean]);
					}
				}
				if (row.identifier.endsWith("_reverse")) {
					const lid = row.identifier.slice("lid-mapping-".length, -"_reverse".length);
					if (lid && val) pairs.push({ lid, pn: val });
				} else {
					const pn = row.identifier.slice("lid-mapping-".length);
					if (pn && val) pairs.push({ lid: val, pn });
				}
			} catch {}
		}
		if (dirtyEntries.length) {
			await backend.storeBatch(sessionName, dirtyEntries).catch(() => {});
		}
	} catch {}
	return pairs;
};

const normalizeLidPairEntries = (items) => {
	const entries = [];
	for (const { lid, pn } of items) {
		if (!lid || !pn) continue;
		const lidUser = String(lid)
			.split("@")[0]
			.replace(/[^0-9]/g, "");
		const pnUser = String(pn)
			.split("@")[0]
			.replace(/[^0-9]/g, "");
		if (!lidUser || !pnUser || lidUser === pnUser) continue;
		entries.push([`lid-mapping-${pnUser}`, lidUser]);
		entries.push([`lid-mapping-${lidUser}_reverse`, pnUser]);
	}
	return entries;
};

export const saveLidMappings = async (sessionPath, items = []) => {
	if (!sessionPath || !Array.isArray(items) || items.length === 0) return;
	const entries = normalizeLidPairEntries(items);
	if (!entries.length) return;

	if (detectDialect(sessionPath) === "local") {
		try {
			const folder = sessionPath === "database.json" || !sessionPath ? "nazedev" : sessionPath;
			await fs.promises.mkdir(folder, { recursive: true });
			for (const [identifier, val] of entries) {
				await fs.promises.writeFile(path.join(folder, `${identifier}.json`), JSON.stringify(val, BufferJSON.replacer), "utf-8");
			}
		} catch {}
		return;
	}

	try {
		const sessionName = getSessionName(sessionPath);
		const backend = await getAuthBackend(sessionPath);
		await backend.storeBatch(sessionName, entries);
	} catch {}
};

export const saveLidMapping = async (sessionPath, lid, pn) => {
	if (!sessionPath || !lid || !pn) return;
	await saveLidMappings(sessionPath, [{ lid, pn }]);
};

const isValidGroupMetadata = (metadata) => Boolean(metadata && Array.isArray(metadata.participants) && metadata.participants.length > 0);

export const resolveBrowserConfig = (browserOpt) => {
	const raw = browserOpt ?? (process.argv.includes("--android") ? "android" : process.env.BOT_BROWSER || global.browser || "ubuntu");
	if (Array.isArray(raw) && raw.length === 3) return raw.map(String);
	const mode = String(raw || "ubuntu").trim();
	const lower = mode.toLowerCase();
	if (lower === "android" || lower.startsWith("android:")) {
		const label = mode.includes(":") ? mode.slice(mode.indexOf(":") + 1).trim() || "13" : "13";
		return typeof Browsers.android === "function" ? Browsers.android(label) : [label, "Android", ""];
	}
	if (lower === "macos") return Browsers.macOS("Chrome");
	if (lower === "windows") return Browsers.windows("Chrome");
	return Browsers.ubuntu("Chrome");
};

export const isAndroidBrowser = (browserOpt) => {
	const cfg = resolveBrowserConfig(browserOpt);
	return String(cfg[1] || "").toLowerCase().includes("android");
};

export function createSocketConfig({ version, logger, state, msgRetryCounterCache, getMessage, stores = [] }) {
	return {
		version,
		logger,
		getMessage,
		cachedGroupMetadata: async (jid) => {
			if (!jid || typeof jid !== "string") return undefined;
			const id = jid.includes(":") ? jid.replace(/:.*@/, "@") : jid;
			for (const store of stores) {
				if (!store?.groupMetadata) continue;
				const match = store.groupMetadata[id] || store.groupMetadata[jid];
				if (isValidGroupMetadata(match)) return match;
			}
			return undefined;
		},
		syncFullHistory: false,
		maxMsgRetryCount: 5,
		msgRetryCounterCache,
		retryRequestDelayMs: 250,
		enableAutoSessionRecreation: true,
		enableRecentMessageCache: true,
		defaultQueryTimeoutMs: 60000,
		connectTimeoutMs: 60000,
		keepAliveIntervalMs: 30000,
		browser: resolveBrowserConfig(),
		generateHighQualityLinkPreview: false,
		transactionOpts: {
			maxCommitRetries: 10,
			delayBetweenTriesMs: 3000,
		},
		appStateMacVerification: {
			patch: true,
			snapshot: true,
		},
		auth: {
			creds: state.creds,
			keys: makeCacheableSignalKeyStore(state.keys, logger),
		},
	};
}
