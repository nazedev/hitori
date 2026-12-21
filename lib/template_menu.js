import "../settings.js";
import fs from "fs";
import chalk from "chalk";
import { fileURLToPath } from "url";

import { reSize } from "./function.js";

const __filename = fileURLToPath(import.meta.url);

async function setTemplateMenu(sock, type, m, prefix, setv, db, options = {}) {
	let hitObj = db?.hit || {};
	let total = Object.entries(hitObj)
		.sort((a, b) => b[1] - a[1])
		.slice(0, Math.min(7, Object.keys(hitObj).length))
		.filter(([command]) => command !== "totalcmd" && command !== "todaycmd")
		.slice(0, 5);

	let text = `╭──❍「 *TOP MENU* 」❍\n`;

	if (total && total.length >= 5) {
		total.forEach(([command, hit], index) => {
			text += `│${setv} ${prefix}${command}: ${hit} hits\n`;
		});
		text += "╰──────❍";
	} else
		text += `│${setv} ${prefix}ai
│${setv} ${prefix}brat
│${setv} ${prefix}tiktok
│${setv} ${prefix}cekmati
│${setv} ${prefix}allmenu
╰──────❍`;

	if (type == 1 || type == "buttonMessage") {
		await sock.sendButtonMsg(
			m.chat,
			{
				text: `Halo @${m.sender.split("@")[0]}\n` + text,
				footer: options.ucapanWaktu,
				mentions: [m.sender],
				contextInfo: {
					forwardingScore: 10,
					isForwarded: true,
				},
				buttons: [
					{
						buttonId: `${prefix}allmenu`,
						buttonText: { displayText: "All Menu" },
						type: 1,
					},
					{
						buttonId: `${prefix}sc`,
						buttonText: { displayText: "SC" },
						type: 1,
					},
				],
			},
			{ quoted: m },
		);
	} else if (type == 2 || type == "listMessage") {
		await sock.sendButtonMsg(
			m.chat,
			{
				text: `Halo @${m.sender.split("@")[0]}\n` + text,
				footer: options.ucapanWaktu,
				mentions: [m.sender],
				contextInfo: {
					forwardingScore: 10,
					isForwarded: true,
				},
				buttons: [
					{
						buttonId: `${prefix}allmenu`,
						buttonText: { displayText: "All Menu" },
						type: 1,
					},
					{
						buttonId: `${prefix}sc`,
						buttonText: { displayText: "SC" },
						type: 1,
					},
					{
						buttonId: "list_button",
						buttonText: { displayText: "list" },
						nativeFlowInfo: {
							name: "single_select",
							paramsJson: JSON.stringify({
								title: "List Menu",
								sections: [
									{
										title: "List Menu",
										rows: [
											{
												title: "All Menu",
												id: `${prefix}allmenu`,
											},
											{
												title: "Bot Menu",
												id: `${prefix}botmenu`,
											},
											{
												title: "Group Menu",
												id: `${prefix}groupmenu`,
											},
											{
												title: "Search Menu",
												id: `${prefix}searchmenu`,
											},
											{
												title: "Download Menu",
												id: `${prefix}downloadmenu`,
											},
											{
												title: "Quotes Menu",
												id: `${prefix}quotesmenu`,
											},
											{
												title: "Tools Menu",
												id: `${prefix}toolsmenu`,
											},
											{
												title: "Ai Menu",
												id: `${prefix}aimenu`,
											},
											{
												title: "Stalker Menu",
												id: `${prefix}stalkermenu`,
											},
											{
												title: "Random Menu",
												id: `${prefix}randommenu`,
											},
											{
												title: "Anime Menu",
												id: `${prefix}animemenu`,
											},
											{
												title: "Game Menu",
												id: `${prefix}gamemenu`,
											},
											{
												title: "Fun Menu",
												id: `${prefix}funmenu`,
											},
											{
												title: "Owner Menu",
												id: `${prefix}ownermenu`,
											},
										],
									},
								],
							}),
						},
						type: 2,
					},
				],
			},
			{ quoted: m },
		);
	} else if (type == 3 || type == "documentMessage") {
		let profile;
		try {
			profile = await sock.profilePictureUrl(m.sender, "image");
		} catch (e) {
			profile = global.fake?.anonim || "";
		}
		const ownerNum = (global.owner && global.owner[0]) || "0";
		const menunya = `
╭──❍「 *USER INFO* 」❍
├ *Nama* : ${m.pushName ? m.pushName : "Tanpa Nama"}
├ *Id* : @${m.sender.split("@")[0]}
├ *User* : ${options.isVip ? "VIP" : options.isPremium ? "PREMIUM" : "FREE"}
├ *Limit* : ${options.isVip ? "VIP" : (db?.users?.[m.sender]?.limit ?? 0)}
├ *Uang* : ${(db?.users?.[m.sender]?.money ?? 0).toLocaleString("id-ID")}
╰─┬────❍
╭─┴─❍「 *BOT INFO* 」❍
├ *Nama Bot* : ${db?.set?.[options.botNumber]?.botname || "Naze Bot"}
├ *Owner* : @${ownerNum.split("@")[0]}
├ *Mode* : ${sock.public ? "Public" : "Self"}
├ *Prefix* :${db?.set?.[options.botNumber]?.multiprefix ? "「 MULTI-PREFIX 」" : " *" + prefix + "*"}
╰─┬────❍
╭─┴─❍「 *ABOUT* 」❍
├ *Date* : ${options.date}
├ *Day* : ${options.locale_day}
├ *Time* : ${options.date_time}
╰──────❍\n`;
		await sock.sendMessageV3(
			m.chat,
			{
				text: menunya + text,
				title: options.author,
				description: options.packname,
				...(global.fake?.thumbnail ? { thumbnail: global.fake.thumbnail } : { thumbnailUrl: profile }),
				sourceUrl: global.my?.gh || "",
				mentions: [m.sender, "0@s.whatsapp.net", ownerNum.includes("@") ? ownerNum : ownerNum + "@s.whatsapp.net"],
				contextInfo: {
					forwardingScore: 1,
					isForwarded: true,
					forwardedNewsletterMessageInfo: {
						newsletterJid: global.my?.ch || "",
						serverMessageId: null,
						newsletterName: "Join For More Info",
					},
				},
			},
			{ quoted: m },
		);
	} else if (type == 4 || type == "locationMessage") {
		let thumb = await reSize(global.fake.thumbnail2, 300, 300);
		await sock.sendButtonMsg(
			m.chat,
			{
				location: {
					name: `${db?.set?.[options.botNumber]?.botname || "Naze Bot"}`,
					address: `Created By ${options.author}`,
					jpegThumbnail: thumb,
				},
				text: `${options.ucapanWaktu} @${m.sender.split("@")[0]}\n${text}`,
				footer: "Klik tombol di bawah untuk melihat semua menu.",
				mentions: [m.sender],
				buttons: [
					{ buttonId: ".allmenu", buttonText: { displayText: "🔖 All Menu" }, type: 1 },
					{ buttonId: ".donasi", buttonText: { displayText: "💵 Donasi" }, type: 1 },
				],
			},
			{ quoted: m },
		);
	} else if (type == 5 || type == "videoMessage") {
	} else {
		m.reply(`${options.ucapanWaktu} @${m.sender.split("@")[0]}\nSilahkan Gunakan ${prefix}allmenu\nUntuk Melihat Semua Menunya`);
	}
}

let currentSetTemplateMenu = setTemplateMenu;

export default async function (...args) {
	return currentSetTemplateMenu(...args);
}

if (!global.__templateMenuWatcher) {
	try {
		let reloadTimer = null;
		global.__templateMenuWatcher = fs.watch(__filename, () => {
			if (reloadTimer) clearTimeout(reloadTimer);
			reloadTimer = setTimeout(async () => {
				try {
					console.log(chalk.yellowBright(`[UPDATE] ${__filename}`));
					const newModule = await import(`${import.meta.url}?update=${Date.now()}`);
					if (typeof newModule.default === "function") {
						currentSetTemplateMenu = newModule.default;
					}
				} catch (e) {
					console.error("[TEMPLATE_MENU]", e);
				}
			}, 300);
		});
		global.__templateMenuWatcher.unref?.();
	} catch {}
}
