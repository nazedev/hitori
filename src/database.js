import "../settings.js";
import fs from "fs";
import path from "path";
import { jidNormalizedUser } from "baileys";
import { compressMessage } from "../lib/function.js";

// [CONST]
const MAX_SAFE_BALANCE = 999999999999999;

const TIME_UNITS = {
	y: 31536000000,
	w: 604800000,
	d: 86400000,
	h: 3600000,
	m: 60000,
	s: 1000,
	ms: 1,
};

const DEFAULT_GAME_KEYS = [
	"suit",
	"chess",
	"chat_ai",
	"menfes",
	"tekateki",
	"tictactoe",
	"tebaklirik",
	"kuismath",
	"cangkulan",
	"werewolf",
	"tebaklagu",
	"tebakkata",
	"family100",
	"susunkata",
	"tebakbom",
	"ulartangga",
	"tebakkimia",
	"caklontong",
	"tebakangka",
	"tebaknegara",
	"tebakgambar",
	"tebakbendera",
];

const isSslEnabled = (name, url) => {
	const opt = global?.database?.options;
	if (opt?.ssl === true) return true;
	const dbOpt = name === "bot_store" ? opt?.store : name === "bot_database" ? opt?.database : opt?.[name];
	if (typeof dbOpt === "object" && dbOpt?.ssl === true) return true;
	return typeof url === "string" && (/tidbcloud|psdb|planetscale|supabase|neon|heroku|render|azure|rds\.amazonaws|cloud|aiven/i.test(url) || /ssl=true|tls=true|sslmode=require/i.test(url));
};

const serializeDbData = (data, name, stripId = false) => {
	const isStore = name === "store" || name === "bot_store";
	return JSON.stringify(data, (key, value) => {
		if (stripId && key === "_id") return undefined;
		if (isStore && (key === "keyId" || key === "byId" || key === "_chatAccessOrder")) return undefined;
		if (typeof value === "bigint") return value.toString();
		if (isStore && key === "array" && Array.isArray(value)) {
			return value.map((m) => (typeof m === "object" ? compressMessage(m) : m));
		}
		return value;
	});
};

// [MONGO]
class MongoDB {
	constructor(url = "", name = "database", options = { serverSelectionTimeoutMS: 5000, socketTimeoutMS: 30000, maxPoolSize: 10 }) {
		this.url = url;
		this.name = name;
		this._model = null;
		this.options = options;
		this.isConnecting = false;
		this.isReconnecting = false;
		this.conn = null;
		this.mongoose = null;
	}

	initMongoose = async () => {
		if (this.mongoose) return this.mongoose;
		try {
			const mod = await import("mongoose");
			this.mongoose = mod.default || mod;
			return this.mongoose;
		} catch {
			throw new Error("The 'mongoose' module is not installed! Please run: npm install mongoose");
		}
	};

	_ensureModel = (mongoose) => {
		if (this._model) return;
		const schema = new mongoose.Schema({
			data: { type: Object, required: true, default: {} },
		});
		this._model = this.conn.models[this.name] || this.conn.model(this.name, schema);
	};

	connect = async (retries = 5, delay = 2000) => {
		const mongoose = await this.initMongoose();
		if (this.conn && this.conn.readyState === 1) {
			this._ensureModel(mongoose);
			return;
		}
		if (this._connectPromise) return this._connectPromise;
		this.isConnecting = true;
		this._connectPromise = (async () => {
			while (retries > 0) {
				try {
					console.log(`🔄 Attempting to connect to MongoDB (${this.name})... (Attempt ${6 - retries}/5)`);
					if (!this.conn || this.conn.readyState === 0) {
						if (this.conn) {
							try {
								this.conn.removeAllListeners();
								await this.conn.close().catch(() => {});
							} catch {}
							this.conn = null;
							this._model = null;
						}
						const useSsl = isSslEnabled(this.name, this.url);
						const { useNewUrlParser, useUnifiedTopology, useCreateIndex, useFindAndModify, ...safeOptions } = this.options || {};
						const mongoOpts = {
							serverSelectionTimeoutMS: 5000,
							socketTimeoutMS: 30000,
							maxPoolSize: 10,
							...safeOptions,
							...(useSsl ? { ssl: true, tls: true, tlsAllowInvalidCertificates: false } : {}),
						};
						this.conn = await mongoose.createConnection(this.url, mongoOpts).asPromise();
						this.conn.on("error", () => {});
						this.conn.on("disconnected", async () => {
							if (this.isReconnecting || this._closed) return;
							this.isReconnecting = true;
							console.warn(`❗ MongoDB connection lost (${this.name}). Attempting to reconnect in 5 seconds...`);
							try {
								await new Promise((resolve) => setTimeout(resolve, 5000));
								if (!this._closed) await this.connect().catch(() => {});
							} finally {
								this.isReconnecting = false;
							}
						});
					}
					this._ensureModel(mongoose);
					console.log(`✅ Successfully connected to MongoDB (${this.name}).`);
					this.isReconnecting = false;
					return;
				} catch (e) {
					console.error(`❌ MongoDB connection failed (${this.name}): ${e.message}`);
					await new Promise((res) => setTimeout(res, delay));
					retries--;
				}
			}
			throw new Error(`❌ MongoDB connection failed after multiple attempts (${this.name}).`);
		})().finally(() => {
			this.isConnecting = false;
			this._connectPromise = null;
		});
		return this._connectPromise;
	};

	read = async () => {
		if (!this.conn || this.conn.readyState !== 1) {
			await this.connect();
		}
		let doc = await this._model.findOne({});
		if (!doc) {
			doc = new this._model({ data: {} });
			await doc.save();
		}
		try {
			return JSON.parse(doc.data);
		} catch {
			return doc.data || {};
		}
	};

	write = async (data) => {
		if (!data) return;
		try {
			if (!this.conn || this.conn.readyState !== 1) {
				await this.connect();
			}
			const safeData = serializeDbData(data, this.name, true);
			await this._model.findOneAndUpdate({}, { data: safeData }, { upsert: true, returnDocument: "after", setDefaultsOnInsert: true });
		} catch (e) {
			console.error(`❌ Write MongoDB failed (${this.name}):`, e.message);
		}
	};

	close = async () => {
		this._closed = true;
		if (this.conn) await this.conn.close().catch(() => {});
	};
}

// [SQL]
class SqlDB {
	constructor(url, name = "database") {
		this.url = url;
		this.name = name === "store" ? "bot_store" : "bot_database";
		this.isConnecting = false;
		this.client = null;
		this.queryClient = null;
		this.dialect = /^mysql:\/\//i.test(url) ? "mysql" : "postgres";
	}

	connect = async () => {
		if (this.queryClient) return;
		if (this._connectPromise) return this._connectPromise;
		this.isConnecting = true;
		this._connectPromise = (async () => {
			try {
				if (this.dialect === "mysql") {
					let mysql;
					try {
						mysql = await import("mysql2/promise");
					} catch {
						throw new Error("The 'mysql2' module is not installed! Please run: npm install mysql2");
					}
					const useSsl = isSslEnabled(this.name, this.url);
					const poolConfig =
						typeof this.url === "string"
							? {
									uri: this.url,
									connectTimeout: 5000,
									connectionLimit: 10,
									waitForConnections: true,
									enableKeepAlive: true,
									keepAliveInitialDelay: 10000,
									...(useSsl ? { ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true } } : {}),
								}
							: this.url;
					const pool = mysql.createPool(poolConfig);
					try {
						await pool.execute(`
							CREATE TABLE IF NOT EXISTS \`${this.name}\` (
								id INT AUTO_INCREMENT PRIMARY KEY,
								data JSON NOT NULL
							);
						`);
					} catch (err) {
						await pool.end().catch(() => {});
						throw err;
					}
					this.client = pool;
					this.queryClient = async (sql, params) => this.client.execute(sql, params);
				} else {
					let Pool;
					try {
						const pg = await import("pg");
						Pool = pg.Pool;
					} catch {
						throw new Error("The 'pg' module is not installed! Please run: npm install pg");
					}
					const useSsl = isSslEnabled(this.name, this.url);
					const cleanUrl = typeof this.url === "string" ? this.url.replace(/([?&])sslmode=[^&]+(&|$)/i, "$1").replace(/[?&]$/, "") : this.url;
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
							CREATE TABLE IF NOT EXISTS ${this.name} (
								id SERIAL PRIMARY KEY,
								data JSONB NOT NULL
							);
						`);
					} catch (err) {
						await pool.end().catch(() => {});
						throw err;
					}
					this.client = pool;
					this.queryClient = async (sql, params) => this.client.query(sql, params);
				}
				console.log("✅ Successfully connected to SQL Database.");
			} catch (e) {
				console.error(`❌ SQL connection failed: ${e.message}`);
			} finally {
				this.isConnecting = false;
				this._connectPromise = null;
			}
		})();
		return this._connectPromise;
	};

	read = async () => {
		if (!this.queryClient) await this.connect();
		if (!this.queryClient) return {};
		try {
			if (this.dialect === "mysql") {
				const [rows] = await this.queryClient(`SELECT data FROM \`${this.name}\` WHERE id = 1`);
				if (rows.length === 0) {
					await this.queryClient(`INSERT INTO \`${this.name}\` (id, data) VALUES (1, ?)`, ["{}"]);
					return {};
				}
				return typeof rows[0].data === "string" ? JSON.parse(rows[0].data) : rows[0].data;
			}
			const res = await this.queryClient(`SELECT data FROM ${this.name} WHERE id = 1`);
			if (res.rows.length === 0) {
				await this.queryClient(`INSERT INTO ${this.name} (id, data) VALUES (1, $1)`, ["{}"]);
				return {};
			}
			return typeof res.rows[0].data === "string" ? JSON.parse(res.rows[0].data) : res.rows[0].data;
		} catch (e) {
			console.error("SQL Read Error:", e);
			return {};
		}
	};

	write = async (data) => {
		if (!data) return;
		if (!this.queryClient) await this.connect();
		if (!this.queryClient) return;

		const safeData = serializeDbData(data, this.name, true);
		try {
			if (this.dialect === "mysql") {
				await this.queryClient(`INSERT INTO \`${this.name}\` (id, data) VALUES (1, ?) ON DUPLICATE KEY UPDATE data = ?`, [safeData, safeData]);
			} else {
				await this.queryClient(`INSERT INTO ${this.name} (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1`, [safeData]);
			}
		} catch (e) {
			console.error("❌ Write SQL Database failed: ", e);
		}
	};

	close = async () => {
		if (this.client?.end) await this.client.end().catch(() => {});
	};
}

// [JSON]
class JsonDB {
	constructor(file = "database.json", name = "database") {
		if (typeof file === "string" && !file.endsWith(".json")) {
			file = file + ".json";
		}
		this.name = name;
		this.data = {};
		this.file = path.join(process.cwd(), "database", file);
		this.isWriting = false;
		this.writePending = false;
		this.debounceTimer = null;
		this.lastBakTime = 0;
		this._debounceResolvers = [];
		this._debounceFirstCall = null;
	}

	_fileExists = async (filePath) => {
		try {
			await fs.promises.access(filePath);
			return true;
		} catch {
			return false;
		}
	};

	_drainDebounceState = () => {
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		this._debounceFirstCall = null;
		const resolvers = this._debounceResolvers || [];
		this._debounceResolvers = [];
		return resolvers;
	};

	_resolveAll = (resolvers) => {
		for (const res of resolvers) {
			try {
				res();
			} catch {}
		}
	};

	read = async () => {
		let data;
		const isExist = await this._fileExists(this.file);
		if (isExist) {
			try {
				const rawData = await fs.promises.readFile(this.file, "utf-8");
				data = JSON.parse(rawData);
			} catch {
				const isBakExist = await this._fileExists(this.file + ".bak");
				if (isBakExist) {
					try {
						const rawBakData = await fs.promises.readFile(this.file + ".bak", "utf-8");
						data = JSON.parse(rawBakData);
						await this.write(data, { immediate: true });
					} catch {
						data = this.data;
						await this.write(this.data, { immediate: true });
					}
				} else {
					data = this.data;
					await this.write(this.data, { immediate: true });
				}
			}
		} else {
			data = this.data;
			await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
			await this.write(this.data, { immediate: true });
		}
		return data;
	};

	writeDebounced = (data, delay = 2000, maxWait = 10000) => {
		this.data = data || (this.name === "store" || this.name === "bot_store" ? global.store : global.db) || this.data || {};
		if (!this._debounceFirstCall) {
			this._debounceFirstCall = Date.now();
		}
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}

		return new Promise((resolve) => {
			this._debounceResolvers.push(resolve);
			const timeSinceFirst = Date.now() - this._debounceFirstCall;
			const timeToWait = Math.max(0, Math.min(delay, maxWait - timeSinceFirst));

			if (timeToWait === 0) {
				this.flush().catch(() => {});
			} else {
				this.debounceTimer = setTimeout(() => this.flush().catch(() => {}), timeToWait);
			}
		});
	};

	flush = async () => {
		const resolvers = this._drainDebounceState();
		try {
			await this.write(this.data, { immediate: true });
		} finally {
			this._resolveAll(resolvers);
		}
	};

	_doWrite = async () => {
		this.isWriting = true;
		let tmpFile = null;
		let renamed = false;
		try {
			const dirname = path.dirname(this.file);
			if (!(await this._fileExists(dirname))) {
				await fs.promises.mkdir(dirname, { recursive: true });
			}
			const now = Date.now();
			if (!this.lastBakTime || now - this.lastBakTime > 30 * 60 * 1000) {
				if (await this._fileExists(this.file)) {
					await fs.promises.copyFile(this.file, this.file + ".bak").catch(() => {});
					this.lastBakTime = now;
				}
			}
			if (Object.keys(this.data).length > 0) {
				const safeData = serializeDbData(this.data, this.name, false);
				tmpFile = `${this.file}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
				await fs.promises.writeFile(tmpFile, safeData, "utf-8");
				for (let i = 0; i < 5; i++) {
					try {
						await fs.promises.rename(tmpFile, this.file);
						renamed = true;
						break;
					} catch {
						await new Promise((r) => setTimeout(r, 50));
					}
				}
				if (!renamed) {
					await fs.promises.copyFile(tmpFile, this.file);
					await fs.promises.unlink(tmpFile).catch(() => {});
					renamed = true;
				}
			}
		} catch (e) {
			if (tmpFile && !renamed) await fs.promises.unlink(tmpFile).catch(() => {});
			console.error("❌ Write Database failed: ", e);
		} finally {
			this.isWriting = false;
		}
	};

	write = async (data, options = {}) => {
		if (options.debounce && !options.immediate) {
			return this.writeDebounced(data, options.delay || 2000, options.maxWait || 10000);
		}
		if (options.immediate && this.debounceTimer) {
			this._resolveAll(this._drainDebounceState());
		}
		this.data = data || (this.name === "store" || this.name === "bot_store" ? global.store : global.db) || this.data || {};
		if (this.isWriting) {
			this.writePending = true;
			if (this._currentWritePromise) {
				await this._currentWritePromise.catch(() => {});
			}
			return;
		}
		const runLoop = async () => {
			do {
				this.writePending = false;
				await this._doWrite();
			} while (this.writePending);
		};
		this._currentWritePromise = runLoop().finally(() => {
			this._currentWritePromise = null;
		});
		await this._currentWritePromise;
	};

	close = async () => {
		if (this.debounceTimer) await this.flush().catch(() => {});
		if (this._currentWritePromise) await this._currentWritePromise.catch(() => {});
	};
}

// [FACTORY]
const dataBase = (source, name = "database") => {
	if (/^mongodb(\+srv)?:\/\//i.test(source)) {
		return new MongoDB(source, name);
	}
	if (/^(mysql|postgres|postgresql)(\+srv)?:\/\//i.test(source)) {
		return new SqlDB(source, name);
	}
	return new JsonDB(source, name);
};

// [STATS]
const cmdAdd = (hit) => {
	if (!hit) return;
	if (!hit.totalcmd) hit.totalcmd = 0;
	if (!hit.todaycmd) hit.todaycmd = 0;
	hit.totalcmd++;
	hit.todaycmd++;
};

const cmdDel = (hit) => {
	if (hit) hit.todaycmd = 0;
};

const cmdAddHit = (hit, feature) => {
	if (!hit) return;
	if (!hit[feature]) hit[feature] = 0;
	hit[feature]++;
};

// [EXPIRED]
const toMs = (str) => {
	if (typeof str === "number") return str;
	if (typeof str !== "string") return 0;
	const match = str.match(/^([\d.]+)\s*(s|m|h|d|w|y|ms)?$/i);
	if (!match) return 0;
	const val = parseFloat(match[1]);
	const unit = (match[2] || "ms").toLowerCase();
	return val * (TIME_UNITS[unit] || 1);
};

const addExpired = ({ id, expired, ...options }, _dir) => {
	const found = _dir.find((a) => a.id == id);
	if (found) {
		found.expired = found.expired + toMs(expired);
	} else {
		_dir.push({ id, expired: Date.now() + toMs(expired), ...options });
	}
};

const getPosition = (id, _dir) => _dir.findIndex((a) => a.id === id || a.url === id);
const getExpired = (id, _dir) => _dir.find((a) => a.id === id || a.url === id)?.expired;
const getStatus = (id, _dir) => _dir.find((a) => a.id === id || a.url === id);
const checkStatus = (id, _dir) => _dir.some((a) => a.id === id || a.url === id);
const getAllExpired = (_dir) => _dir.map((a) => a.id);

const _expiredTimers = new WeakMap();

const checkExpired = (_dir, conn) => {
	if (!Array.isArray(_dir)) return;
	if (_expiredTimers.has(_dir)) {
		clearInterval(_expiredTimers.get(_dir));
	}
	const isGroupMode = Boolean(conn);
	const timer = setInterval(
		() => {
			for (let i = _dir.length - 1; i >= 0; i--) {
				if (Date.now() >= _dir[i].expired) {
					const activeConn = global.sock || conn;
					if (isGroupMode && _dir[i]?.id?.endsWith("@g.us") && activeConn && typeof activeConn.groupLeave === "function") {
						activeConn.groupLeave(_dir[i].id).catch(() => {});
					}
					console.log(`Expired: ${_dir[i].id}`);
					_dir.splice(i, 1);
				}
			}
		},
		5 * 60 * 1000,
	);
	timer.unref?.();
	_expiredTimers.set(_dir, timer);
};

const isValidUserJid = (jid) => Boolean(jid && !jid.endsWith("@g.us") && !jid.endsWith("@newsletter") && !jid.endsWith("@broadcast"));

async function LoadDataBase(sock, m) {
	const botNumber = sock.user?.id ? await sock.decodeJid(sock.user.id) : "";
	global.db = global.db || {};
	global.db.game = global.db.game || {};
	global.db.premium = global.db.premium || [];
	global.db.users = global.db.users || {};
	global.db.groups = global.db.groups || {};
	global.db.set = global.db.set || {};

	const game = global.db.game;
	const premium = global.db.premium;
	const senderResolved = m?.sender && sock.findJidByLid ? sock.findJidByLid(m.sender, global.store) : null;
	if (m?.sender?.endsWith("@lid") && senderResolved?.endsWith("@s.whatsapp.net")) {
		const oldLidUser = global.db.users[m.sender];
		if (oldLidUser) {
			if (!global.db.users[senderResolved]) {
				global.db.users[senderResolved] = oldLidUser;
			} else {
				if (oldLidUser.ban) global.db.users[senderResolved].ban = true;
				if (oldLidUser.vip) global.db.users[senderResolved].vip = true;
			}
			delete global.db.users[m.sender];
		}
		m.sender = senderResolved;
	}
	const rawLidParticipant = m?.key?.participant?.endsWith("@lid") ? jidNormalizedUser(m.key.participant) : null;
	if (rawLidParticipant && m?.sender?.endsWith("@s.whatsapp.net") && global.db.users[rawLidParticipant]) {
		const oldLidUser = global.db.users[rawLidParticipant];
		if (!global.db.users[m.sender]) {
			global.db.users[m.sender] = oldLidUser;
		} else {
			if (oldLidUser.ban) global.db.users[m.sender].ban = true;
			if (oldLidUser.vip) global.db.users[m.sender].vip = true;
		}
		delete global.db.users[rawLidParticipant];
	}
	const hadUserEntry = Boolean((m?.sender && Object.prototype.hasOwnProperty.call(global.db.users, m.sender)) || (senderResolved && Object.prototype.hasOwnProperty.call(global.db.users, senderResolved)));
	const user = (m?.sender && global.db.users[m.sender]) || {};
	const setBot = (botNumber && global.db.set[botNumber]) || {};

	if (botNumber) global.db.set[botNumber] = setBot;
	if (isValidUserJid(m?.sender)) global.db.users[m.sender] = user;

	const defaultSetBot = {
		lang: "id",
		limit: 0,
		money: 0,
		status: 0,
		log: true,
		join: false,
		public: true,
		anticall: false,
		original: true,
		readsw: false,
		autobio: false,
		autoread: false,
		antispam: false,
		autotyping: false,
		welcomepc: false,
		welcomepcText: "",
		grouponly: true,
		multiprefix: false,
		privateonly: true,
		whitelistonly: false,
		didyoumean: false,
		author: global.author || "Nazedev",
		authorPrefix: "",
		autobackup: false,
		botname: global.botname || "Hitori Bot",
		packname: global.packname || "Bot WhatsApp",
		template: "documentMessage",
		owner: [...(global.owner || [])],
		whitelist: [],
	};
	for (const key in defaultSetBot) {
		if (!(key in setBot)) setBot[key] = defaultSetBot[key];
	}

	const limitUser = user.vip ? global.limit.vip : checkStatus(m.sender, premium) ? global.limit.premium : global.limit.free;
	const moneyUser = user.vip ? global.money.vip : checkStatus(m.sender, premium) ? global.money.premium : global.money.free;

	const now = Date.now();
	const defaultUser = {
		vip: false,
		ban: false,
		afkTime: -1,
		afkReason: "",
		register: false,
		welcomed: hadUserEntry,
		limit: limitUser,
		money: moneyUser,
		lastclaim: now,
		lastbegal: now,
		lastrampok: now,
	};
	for (const key in defaultUser) {
		if (!(key in user)) user[key] = defaultUser[key];
	}

	if (typeof user.money !== "number" || isNaN(user.money) || !isFinite(user.money)) {
		user.money = moneyUser;
	} else if (user.money > MAX_SAFE_BALANCE) {
		user.money = MAX_SAFE_BALANCE;
	}

	if (typeof user.limit !== "number" || isNaN(user.limit) || !isFinite(user.limit)) {
		user.limit = limitUser;
	} else if (user.limit > MAX_SAFE_BALANCE) {
		user.limit = MAX_SAFE_BALANCE;
	}

	if (m.isGroup) {
		const group = global.db.groups[m.chat] || {};
		global.db.groups[m.chat] = group;

		const defaultGroup = {
			url: "",
			text: {},
			warn: {},
			tagsw: {},
			nsfw: false,
			mute: false,
			leave: false,
			setinfo: false,
			antilink: false,
			antilinkch: false,
			demote: false,
			antitoxic: false,
			promote: false,
			welcome: false,
			antivirtex: false,
			antitagsw: false,
			antidelete: false,
			antihidetag: false,
			waktusholat: false,
		};
		for (const key in defaultGroup) {
			if (!(key in group)) group[key] = defaultGroup[key];
		}
	}

	for (const key of DEFAULT_GAME_KEYS) {
		if (!game[key]) game[key] = {};
	}
}

// [GROUP]
const groupMetadataTimers = {};

function scheduleGroupMetaRefresh(sock, store, chatId) {
	clearTimeout(groupMetadataTimers[chatId]);
	groupMetadataTimers[chatId] = setTimeout(async () => {
		try {
			const fetched = await sock.groupMetadata(chatId).catch(() => null);
			if (fetched?.participants?.length) {
				const prevLabels = store.groupMetadata?.[chatId]?.memberLabels;
				store.groupMetadata[chatId] = prevLabels ? { ...fetched, memberLabels: prevLabels } : fetched;
				sock.updateLidMapping?.(fetched.participants);
			}
		} finally {
			delete groupMetadataTimers[chatId];
		}
	}, 5000);
	groupMetadataTimers[chatId].unref?.();
}

async function GroupUpdate(sock, m, store) {
	const clearParse = (parse) => {
		try {
			return JSON.parse(parse);
		} catch {
			return parse;
		}
	};
	if (!m.messageStubType || !m.isGroup) return;
	if (!store?.groupMetadata?.[m.chat]) return;

	const senderPn = sock.findJidByLid?.(m.sender) || m.sender;
	const admin = `@${senderPn.split("@")[0]}`;
	const metadata = store.groupMetadata[m.chat];
	const normalizedTarget = clearParse(m.messageStubParameters?.[0]);

	const resolveDisplayId = (rawId) => {
		if (!rawId) return rawId;
		const r = sock.findJidByLid?.(rawId);
		return r && r.endsWith("@s.whatsapp.net") ? r : rawId;
	};

	const type = m.messageStubType;
	const messages = {
		1: "mereset link grup!",
		21: `mengubah Subject Grup menjadi :\n*${normalizedTarget}*`,
		22: "telah mengubah icon grup.",
		23: "mereset link grup!",
		24: `mengubah deskripsi grup.\n\n${normalizedTarget}`,
		25: `telah mengatur agar *${normalizedTarget == "on" ? "hanya admin" : "semua peserta"}* yang dapat mengedit info grup.`,
		26: `telah *${normalizedTarget == "on" ? "menutup" : "membuka"}* grup!\nSekarang ${normalizedTarget == "on" ? "hanya admin yang" : "semua peserta"} dapat mengirim pesan.`,
		29: `telah menjadikan @${resolveDisplayId(normalizedTarget?.id)?.split("@")?.[0]} sebagai admin.`,
		30: `telah memberhentikan @${resolveDisplayId(normalizedTarget?.id)?.split("@")?.[0]} dari admin.`,
		72: `mengubah durasi pesan sementara menjadi *@${normalizedTarget}*`,
		123: "menonaktifkan pesan sementara.",
		132: "mereset link grup!",
		172: `@${normalizedTarget?.pn?.split("@")?.[0]} meminta bergabung`,
	};

	if (sock.public && global.db?.groups?.[m.chat]?.setinfo && messages[type]) {
		if (!((type === 29 && global.db?.groups?.[m.chat]?.promote) || (type === 30 && global.db?.groups?.[m.chat]?.demote))) {
			const rawTargetId = normalizedTarget?.id || normalizedTarget;
			const resolvedTargetId = resolveDisplayId(String(rawTargetId || ""));
			await sock.sendMessage(
				m.chat,
				{
					text: `${admin} ${messages[type]}`,
					mentions: [...new Set([m.sender, senderPn, ...(String(rawTargetId).includes("@") ? [rawTargetId, resolvedTargetId] : [])].filter(Boolean))],
				},
				{ ephemeralExpiration: m.expiration || m?.metadata?.ephemeralDuration || store?.messages[m.chat]?.array?.slice(-1)[0]?.metadata?.ephemeralDuration || 0 },
			);
		}
	}

	if (type === 20) {
		scheduleGroupMetaRefresh(sock, store, m.chat);
	} else if (type === 29 || type === 30) {
		const targetSet = new Set(
			(typeof normalizedTarget === "object" && normalizedTarget ? [normalizedTarget.id, normalizedTarget.pn, normalizedTarget.phoneNumber, normalizedTarget.lid] : [normalizedTarget])
				.filter(Boolean)
				.map((j) => jidNormalizedUser(String(j))),
		);
		if (targetSet.size === 0) return;
		const newAdminValue = type === 29 ? "admin" : null;
		let matched = false;
		if (metadata?.participants?.length) {
			metadata.participants = metadata.participants.map((p) => {
				const keys = [p.id, p.phoneNumber, p.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
				if (keys.some((k) => targetSet.has(k))) {
					matched = true;
					return { ...p, admin: newAdminValue };
				}
				return p;
			});
		}
		if (!matched) scheduleGroupMetaRefresh(sock, store, m.chat);
	} else if (type === 27) {
		const rawTarget = normalizedTarget?.id || normalizedTarget;
		if (rawTarget && !metadata?.participants?.some((a) => a.id === rawTarget || a.phoneNumber === rawTarget)) {
			scheduleGroupMetaRefresh(sock, store, m.chat);
		}
	} else if (type === 28 || type === 32) {
		const targetSet = new Set(
			(typeof normalizedTarget === "object" && normalizedTarget ? [normalizedTarget.id, normalizedTarget.pn, normalizedTarget.phoneNumber, normalizedTarget.lid] : [normalizedTarget])
				.filter(Boolean)
				.map((j) => jidNormalizedUser(String(j))),
		);
		if (targetSet.size === 0) return;
		const botJids = [sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
		if (m.fromMe && botJids.some((j) => targetSet.has(j))) {
			delete store.messages[m.chat];
			delete store.presences[m.chat];
			delete store.groupMetadata[m.chat];
		}
		if (metadata && metadata.participants) {
			metadata.participants = metadata.participants.filter((p) => {
				const keys = [p.id, p.phoneNumber, p.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
				return !keys.some((k) => targetSet.has(k));
			});
		}
	} else if (type !== 2) {
		console.log({
			messageStubType: m.messageStubType,
			type,
			messageStubParameters: m.messageStubParameters,
		});
	}
}

// [EXPORTS]
export { dataBase, cmdAdd, cmdDel, cmdAddHit, addExpired, getPosition, getStatus, getExpired, checkStatus, getAllExpired, checkExpired, LoadDataBase, GroupUpdate, groupMetadataTimers };
