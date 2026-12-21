import "../settings.js";

import fs from "fs";
import pino from "pino";
import chalk from "chalk";
import { Boom } from "@hapi/boom";
import NodeCache from "node-cache";
import baileys, { DisconnectReason, fetchLatestWaWebVersion } from "baileys";

import { useCustomAuthState, createSocketConfig } from "./auth.js";
import { GroupParticipantsUpdate, MessagesUpsert, Solving, updateLidMapping } from "./message.js";

global.client = {};
const msgRetryCounterCache = new NodeCache({ stdTTL: 60 * 60, useClones: false });
const WAConnection = baileys.default || baileys.makeWASocket || baileys;
const cloneReconnectTimers = new Map();
const cloneReconnectAttempts = new Map();

function clearCloneReconnect(from) {
	const timer = cloneReconnectTimers.get(from);
	if (timer) {
		clearTimeout(timer);
		cloneReconnectTimers.delete(from);
	}
}

async function CloneBot(sock, from, m, store) {
	clearCloneReconnect(from);
	const cloneStore = {
		contacts: {},
		presences: {},
		messages: {},
		groupMetadata: {},
		loadMessage(remoteJid, id) {
			const chatStore = this.messages?.[remoteJid];
			if (!chatStore) return null;
			if (chatStore.byId instanceof Map && chatStore.byId.has(id)) return chatStore.byId.get(id);
			return Array.isArray(chatStore.array) ? chatStore.array.find((item) => item?.key?.id === id) || null : null;
		},
	};
	async function startCloneBot() {
		try {
			const { version } = await fetchLatestWaWebVersion();
			const mainPath = global.database?.path || global.database?.url || "nazedev";
			const isRemoteSession = /^(mongodb(\+srv)?|mysql|postgres(ql)?)(\+srv)?:\/\//i.test(mainPath);
			const cloneSessionPath = isRemoteSession ? mainPath : `./database/clonebot/${from}`;

			const { state, saveCreds } = await useCustomAuthState(cloneSessionPath);
			const level = pino({ level: "silent" });

			const getMessage = async (key) => {
				const msg = cloneStore.loadMessage(key.remoteJid, key.id);
				return msg?.message || undefined;
			};

			client[from] = WAConnection(
				createSocketConfig({
					version,
					logger: level,
					state,
					msgRetryCounterCache,
					getMessage,
					stores: [cloneStore],
				}),
			);

			await Solving(client[from], cloneStore, cloneSessionPath);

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

			if (client[from].ws) {
				client[from].ws.on("CB:message", (node) => {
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
				client[from].ws.on("CB:status", async (node) => {
					try {
						if (typeof client[from].sendMessageAck === "function") {
							await client[from].sendMessageAck(node).catch(() => {});
						} else if (node?.attrs?.id) {
							await client[from]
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

			client[from].pairingStarted = false;

			client[from].ev.on("creds.update", saveCreds);

			client[from].ev.on("connection.update", async (update) => {
				const { connection, lastDisconnect, receivedPendingNotifications } = update;
				if (connection === "connecting" && !client[from]?.authState?.creds?.registered && !client[from]?.pairingStarted) {
					client[from].pairingStarted = true;
					setTimeout(async () => {
						if (!client[from]) return;
						try {
							fs.rmSync("./database/clonebot/" + from, { recursive: true, force: true });
						} catch (e) {
							console.log(chalk.yellow(`[CLONEBOT] Notice: Could not remove old creds for ${from}: ${e.message}`));
						}
						try {
							const randomPart = Math.random().toString(36).substring(2, 6).toUpperCase();
							let code = await client[from].requestPairingCode(from.replace(/[^0-9]/g, ""), "NAZE" + randomPart);
							if (!client[from]) return;
							m.reply(`Your Pairing Code : ${code?.match(/.{1,4}/g)?.join("-") || code}`);
						} catch (e) {
							console.log(chalk.redBright(`[CLONEBOT] Error requesting pairing code for ${from}: ${e.message}`));
							m.reply("Gagal meminta kode pairing clone bot!");
						}
					}, 3000);
				}
				if (connection === "close") {
					if (!client[from]) return;
					const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
					console.log(reason);
					if (reason === DisconnectReason.loggedOut) {
						m.reply("Scan again and Run...");
						StopCloneBot(sock, from, m);
					} else if (reason === DisconnectReason.forbidden) {
						m.reply("Connection Failure, Scan again and Run...");
						StopCloneBot(sock, from, m);
					} else if (reason === DisconnectReason.multideviceMismatch) {
						m.reply("Scan again...");
						StopCloneBot(sock, from, m);
					} else if (reason === DisconnectReason.connectionReplaced) {
						m.reply("Session digantikan di perangkat lain.");
						StopCloneBot(sock, from, m);
					} else {
						const attempts = (cloneReconnectAttempts.get(from) || 0) + 1;
						cloneReconnectAttempts.set(from, attempts);
						if ((reason === DisconnectReason.badSession && attempts > 3) || attempts > 10) {
							m.reply(reason === DisconnectReason.badSession ? "Session rusak, silakan pairing ulang." : "Gagal terhubung kembali setelah beberapa percobaan.");
							StopCloneBot(sock, from, m);
							return;
						}
						try {
							client[from]?.ev?.removeAllListeners?.();
						} catch {}
						try {
							client[from]?.ws?.removeAllListeners?.();
						} catch {}
						try {
							client[from]?.end?.();
						} catch {}
						if (cloneReconnectTimers.has(from)) return;
						const delayMs = Math.min(30000, 3000 * Math.pow(1.5, attempts - 1)) + Math.floor(Math.random() * 1000);
						const timer = setTimeout(() => {
							cloneReconnectTimers.delete(from);
							if (!client[from]) return;
							CloneBot(sock, from, m, store);
						}, delayMs);
						cloneReconnectTimers.set(from, timer);
					}
				}
				if (connection == "open") {
					clearCloneReconnect(from);
					cloneReconnectAttempts.delete(from);
					let botNumber = await client[from].decodeJid(client[from].user.id);
					if (typeof global.db?.set?.[botNumber]?.public === "boolean") {
						client[from].public = global.db.set[botNumber].public;
					}
					if (client[from]?.user?.lid && client[from]?.user?.id) {
						updateLidMapping({ lid: client[from].user.lid, pn: client[from].user.id });
					}
					client[from]
						.groupFetchAllParticipating?.()
						.then((groups) => {
							if (!groups) return;
							for (const [jid, meta] of Object.entries(groups)) {
								const prevLabels = cloneStore.groupMetadata[jid]?.memberLabels;
								cloneStore.groupMetadata[jid] = prevLabels ? { ...meta, memberLabels: prevLabels } : meta;
								updateLidMapping(meta);
							}
						})
						.catch(() => {});
					if (global.db?.set?.[botNumber] && !global.db?.set?.[botNumber]?.join) {
						global.db.set[botNumber].original = false;
						if (global.my?.ch?.length > 0 && global.my.ch.includes("@newsletter")) {
							if (global.my.ch) await client[from].newsletterMsg(global.my.ch, { type: "follow" }).catch((e) => {});
							global.db.set[botNumber].join = true;
						}
					}
				}
				if (receivedPendingNotifications == "true") {
					client[from].ev.flush();
				}
			});

			client[from].ev.on("call", async (call) => {
				let botNumber = await client[from].decodeJid(client[from].user.id);
				if (global.db?.set?.[botNumber]?.anticall) {
					for (let id of call) {
						if (id.status === "offer") {
							let msg = await client[from].sendMessage(id.from, { text: `Saat Ini, Kami Tidak Dapat Menerima Panggilan ${id.isVideo ? "Video" : "Suara"}.\nJika @${id.from.split("@")[0]} Memerlukan Bantuan, Silakan Hubungi Owner :)`, mentions: [id.from] });
							await client[from].sendContact(id.from, global.owner, msg);
							await client[from].rejectCall(id.id, id.from);
						}
					}
				}
			});

			client[from].ev.on("groups.upsert", (groups) => {
				for (let n of groups) {
					if (cloneStore.groupMetadata[n.id]) {
						Object.assign(cloneStore.groupMetadata[n.id], n);
					} else cloneStore.groupMetadata[n.id] = n;
					updateLidMapping(n);
				}
			});

			client[from].ev.on("groups.update", (update) => {
				for (let n of update) {
					if (cloneStore.groupMetadata[n.id]) {
						Object.assign(cloneStore.groupMetadata[n.id], n);
					}
					updateLidMapping(n);
				}
			});

			client[from].ev.on("lid-mapping.update", (update) => {
				updateLidMapping(update);
			});

			client[from].ev.on("contacts.upsert", (contacts) => {
				for (const contact of contacts) {
					cloneStore.contacts[contact.id] = Object.assign(cloneStore.contacts[contact.id] || {}, contact);
					updateLidMapping(contact);
				}
				if (Object.keys(cloneStore.contacts).length > 5000) {
					Object.keys(cloneStore.contacts)
						.slice(0, 500)
						.forEach((k) => delete cloneStore.contacts[k]);
				}
			});

			client[from].ev.on("contacts.update", (contacts) => {
				for (const contact of contacts) {
					cloneStore.contacts[contact.id] = Object.assign(cloneStore.contacts[contact.id] || {}, contact);
					updateLidMapping(contact);
				}
				if (Object.keys(cloneStore.contacts).length > 5000) {
					Object.keys(cloneStore.contacts)
						.slice(0, 500)
						.forEach((k) => delete cloneStore.contacts[k]);
				}
			});

			client[from].ev.on("presence.update", (update) => {
				const { id, presences } = update;
				cloneStore.presences[id] = cloneStore.presences[id] || {};
				for (const jid in presences) {
					presences[jid].timestamp = Date.now();
				}
				Object.assign(cloneStore.presences[id], presences);
				if (Object.keys(cloneStore.presences).length > 500) {
					Object.keys(cloneStore.presences)
						.slice(0, 50)
						.forEach((k) => delete cloneStore.presences[k]);
				}
			});

			client[from].ev.on("group-participants.update", async (update) => {
				await GroupParticipantsUpdate(client[from], update, cloneStore);
			});

			client[from].ev.on("messages.upsert", async (message) => {
				await MessagesUpsert(client[from], message, cloneStore);
			});

			return client[from];
		} catch (e) {
			console.log(chalk.redBright(`[ERROR] ${e}`));
		}
	}
	return startCloneBot();
}

async function StopCloneBot(sock, from, m) {
	clearCloneReconnect(from);
	cloneReconnectAttempts.delete(from);
	if (!Object.keys(client).includes(from)) {
		return sock.sendMessage(m.chat, { text: "Anda Tidak Sedang clonebot!" }, { quoted: m });
	}
	try {
		client[from].ev.removeAllListeners();
		if (client[from].ws) client[from].ws.close();
		client[from].end("Stop");
	} catch (e) {
		console.log(chalk.redBright(`[ERROR] ${e}`));
	}
	delete client[from];
	try {
		await fs.promises.rm(`./database/clonebot/${from}`, { recursive: true, force: true });
	} catch (e) {
		console.log(chalk.yellow(`[CLONEBOT] Notice: Could not remove directory on Windows: ${e.message}`));
	}
	return m.reply("Sukses Keluar Dari Sessi Jadi bot");
}

async function ListCloneBot(sock, m) {
	let teks = "List Clone Bot :\n\n";
	for (let CloneBot of Object.values(client)) {
		teks += CloneBot.user?.id ? `- @${sock.decodeJid(CloneBot.user.id).split("@")[0]}\n` : "";
	}
	return m.reply(teks);
}

export { CloneBot, StopCloneBot, ListCloneBot };
