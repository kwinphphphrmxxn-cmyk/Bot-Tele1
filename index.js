const { Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, SlashCommandBuilder, REST, Routes } = require('discord.js');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions/index.js');
const { NewMessage } = require('telegram/events/index.js');
const express = require('express');
const config = require('./bot_config');
const db = require('./database');

// --- ระบบ Web Server สำหรับ Render ---
const app = express();
app.get('/', (req, res) => res.send('Bot Status: Online 🟢'));
app.listen(config.port, () => console.log(`[System] Web Server port ${config.port} ready`));

// --- Discord Setup ---
const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
});

const tgClients = new Map();
db.initDatabase();

// --- สรุปยอดรายวันตอนเที่ยงคืน ---
async function sendDailySummary() {
    const users = db.getAllUsers();
    for (const userId of users) {
        const data = db.getUserData(userId);
        const balance = db.getBalance(userId);
        if (data?.webhook && balance > 0) {
            const { gotScraping } = await import('got-scraping');
            const content = `📊 **สรุปยอดรายวัน (${new Date().toLocaleDateString('th-TH')})**\n💰 ยอดรวมที่ได้: **${balance.toFixed(2)} บาท**\n📱 เบอร์ที่รับเงิน: ${data.phones}`;
            try {
                await gotScraping.post(data.webhook, { json: { content } });
                db.setBalance(userId, 0); // รีเซ็ตยอดเมื่อสรุปเสร็จ
            } catch (e) { console.error('Summary Error:', e.message); }
        }
    }
}

function scheduleSummary() {
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0);
    setTimeout(() => {
        sendDailySummary();
        scheduleSummary();
    }, midnight - now);
}

// --- Telegram Worker ---
async function startTelegram(userId) {
    const data = db.getUserData(userId);
    if (!data?.apiId || !data?.apiHash || !data?.session) return { ok: false, msg: 'กรุณาตั้งค่า API และ Session ก่อน' };

    try {
        if (tgClients.has(userId)) await tgClients.get(userId).disconnect();
        const tgClient = new TelegramClient(new StringSession(data.session), parseInt(data.apiId), data.apiHash, { connectionRetries: 5 });
        await tgClient.connect();

        tgClient.addEventHandler(async (event) => {
            const msgText = event.message.message || "";
            const match = msgText.match(/gift\.truemoney\.com\/campaign\/\?v=([a-zA-Z0-9]+)/);
            if (!match) return;
            
            const hash = match[1];
            const phones = data.phones ? data.phones.split(',').map(p => p.trim()) : [];
            const { gotScraping } = await import('got-scraping');

            for (const phone of phones) {
                try {
                    const res = await gotScraping.post(`https://gift.truemoney.com/campaign/vouchers/${hash}/redeem`, {
                        json: { mobile: phone, voucher_hash: hash },
                        headers: { "Content-Type": "application/json" },
                        timeout: { request: 2000 }
                    });
                    const result = JSON.parse(res.body);
                    if (result.status.code === "SUCCESS") {
                        const amount = parseFloat(result.data.my_ticket.amount_baht);
                        db.addBalance(userId, amount);
                        if (data.webhook) {
                            await gotScraping.post(data.webhook, {
                                json: { content: `✅ **รับเงินสำเร็จ!**\n💰 จำนวน: ${amount} บาท\n📱 เบอร์: ${phone}\n🔗 ลิงก์: https://gift.truemoney.com/campaign/?v=${hash}` }
                            });
                        }
                    }
                } catch (e) {}
            }
        }, new NewMessage({}));

        tgClients.set(userId, tgClient);
        return { ok: true };
    } catch (e) { return { ok: false, msg: e.message }; }
}

// --- UI Menu ---
const getMainMenu = (userId) => {
    const data = db.getUserData(userId) || {};
    const balance = db.getBalance(userId) || 0;
    const isRunning = tgClients.has(userId);

    const embed = new EmbedBuilder()
        .setTitle('🛰️ ระบบควบคุมบอทดักซอง')
        .setColor(isRunning ? 0x00FF00 : 0xFF0000)
        .addFields(
            { name: '💰 ยอดสะสมวันนี้', value: `\`${balance.toFixed(2)}\` บาท`, inline: true },
            { name: '⚡ สถานะบอท', value: isRunning ? '🟢 ออนไลน์' : '🔴 ออฟไลน์', inline: true },
            { name: '📱 เบอร์รับเงิน', value: `\`${data.phones || 'ไม่มีข้อมูล'}\``, inline: false }
        );

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('cfg_api').setLabel('ตั้งค่า API').setStyle(ButtonStyle.Secondary).setEmoji('🔑'),
        new ButtonBuilder().setCustomId('cfg_ss').setLabel('ตั้งค่า Session').setStyle(ButtonStyle.Secondary).setEmoji('📜'),
        new ButtonBuilder().setCustomId('cfg_ph').setLabel('เบอร์รับเงิน').setStyle(ButtonStyle.Primary).setEmoji('📱')
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('cfg_wb').setLabel('Webhook').setStyle(ButtonStyle.Secondary).setEmoji('🔔'),
        new ButtonBuilder().setCustomId('bot_run').setLabel('เริ่มทำงาน').setStyle(ButtonStyle.Success).setEmoji('🚀'),
        new ButtonBuilder().setCustomId('bot_stop').setLabel('หยุดทำงาน').setStyle(ButtonStyle.Danger).setEmoji('🛑')
    );
    return { embeds: [embed], components: [row1, row2] };
};

// --- Bot Logic ---
client.on('ready', async () => {
    const rest = new REST({ version: '10' }).setToken(config.token);
    await rest.put(Routes.applicationCommands(client.user.id), {
        body: [new SlashCommandBuilder().setName('show').setDescription('เปิดเมนูควบคุมบอท')]
    });
    scheduleSummary();
    console.log(`[System] บอท ${client.user.tag} พร้อมใช้งาน!`);
});

client.on('interactionCreate', async (i) => {
    if (i.isCommand() && i.commandName === 'show') return i.reply({ ...getMainMenu(i.user.id), ephemeral: true });

    if (i.isButton()) {
        const userId = i.user.id;
        if (i.customId === 'cfg_api') {
            const modal = new ModalBuilder().setCustomId('m_api').setTitle('API Configuration');
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('id').setLabel('API ID').setStyle(TextInputStyle.Short).setRequired(true)),
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('hash').setLabel('API HASH').setStyle(TextInputStyle.Short).setRequired(true))
            );
            return i.showModal(modal);
        }
        if (i.customId === 'cfg_ss') {
            const modal = new ModalBuilder().setCustomId('m_ss').setTitle('Telegram Session');
            modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('s').setLabel('String Session').setStyle(TextInputStyle.Paragraph).setRequired(true)));
            return i.showModal(modal);
        }
        if (i.customId === 'cfg_ph') {
            const modal = new ModalBuilder().setCustomId('m_ph').setTitle('Wallet Numbers');
            modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p').setLabel('ใส่เบอร์คั่นด้วยคอมม่า (,)').setPlaceholder('080xxx,090xxx').setStyle(TextInputStyle.Paragraph).setRequired(true)));
            return i.showModal(modal);
        }
        if (i.customId === 'cfg_wb') {
            const modal = new ModalBuilder().setCustomId('m_wb').setTitle('Notification Webhook');
            modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('w').setLabel('Webhook URL').setStyle(TextInputStyle.Short).setRequired(true)));
            return i.showModal(modal);
        }
        if (i.customId === 'bot_run') {
            await i.deferUpdate();
            const res = await startTelegram(userId);
            if (!res.ok) return i.followUp({ content: `❌ ${res.msg}`, ephemeral: true });
            return i.editReply(getMainMenu(userId));
        }
        if (i.customId === 'bot_stop') {
            if (tgClients.has(userId)) { await tgClients.get(userId).disconnect(); tgClients.delete(userId); }
            return i.update(getMainMenu(userId));
        }
    }

    if (i.isModalSubmit()) {
        let data = db.getUserData(i.user.id) || {};
        if (i.customId === 'm_api') { data.apiId = i.fields.getTextInputValue('id'); data.apiHash = i.fields.getTextInputValue('hash'); }
        if (i.customId === 'm_ss') data.session = i.fields.getTextInputValue('s');
        if (i.customId === 'm_ph') data.phones = i.fields.getTextInputValue('p');
        if (i.customId === 'm_wb') data.webhook = i.fields.getTextInputValue('w');
        db.saveUserData(i.user.id, data);
        return i.reply({ content: '✅ บันทึกข้อมูลเรียบร้อยแล้ว!', ephemeral: true });
    }
});

client.login(config.token);