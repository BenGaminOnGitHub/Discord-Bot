import { eq, and, desc } from "drizzle-orm";
import { db, userLevelsTable, serverConfigTable } from "@workspace/db";
import { EmbedBuilder, type Message, type ChatInputCommandInteraction } from "discord.js";
import { logger } from "./lib/logger";

// ─────────────────────────────────────────────
// XP FORMULA (MEE6-style)
// Level n requires: 5n² + 50n + 100 XP
// ─────────────────────────────────────────────

function xpForLevel(level: number): number {
  return 5 * level * level + 50 * level + 100;
}

function getLevelData(totalXP: number): { level: number; currentXP: number; xpNeeded: number } {
  let level = 0;
  let accumulated = 0;
  while (true) {
    const needed = xpForLevel(level);
    if (accumulated + needed > totalXP) {
      return { level, currentXP: totalXP - accumulated, xpNeeded: needed };
    }
    accumulated += needed;
    level++;
  }
}

function progressBar(current: number, total: number, length = 18): string {
  const filled = Math.min(length, Math.floor((current / total) * length));
  return "█".repeat(filled) + "░".repeat(length - filled);
}

// ─────────────────────────────────────────────
// COOLDOWN TRACKING (in-memory)
// ─────────────────────────────────────────────

const xpCooldowns = new Map<string, number>(); // key: `${guildId}:${userId}`
const XP_COOLDOWN_MS = 60_000;
const XP_MIN = 15;
const XP_MAX = 25;

// ─────────────────────────────────────────────
// DB HELPERS
// ─────────────────────────────────────────────

async function getUserRow(guildId: string, userId: string) {
  const rows = await db.select().from(userLevelsTable)
    .where(and(eq(userLevelsTable.guildId, guildId), eq(userLevelsTable.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

async function upsertUserXP(guildId: string, userId: string, xpGain: number): Promise<{ leveled: boolean; newLevel: number }> {
  let row = await getUserRow(guildId, userId);

  if (!row) {
    await db.insert(userLevelsTable).values({
      guildId, userId, xp: xpGain, level: 0, totalMessages: 1, updatedAt: new Date(),
    }).onConflictDoNothing();
    row = await getUserRow(guildId, userId);
    if (!row) return { leveled: false, newLevel: 0 };
  }

  const oldLevel = row.level;
  const newTotalXP = row.xp + xpGain;
  const { level: newLevel } = getLevelData(newTotalXP);

  await db.update(userLevelsTable)
    .set({ xp: newTotalXP, level: newLevel, totalMessages: row.totalMessages + 1, updatedAt: new Date() })
    .where(and(eq(userLevelsTable.guildId, guildId), eq(userLevelsTable.userId, userId)));

  return { leveled: newLevel > oldLevel, newLevel };
}

// ─────────────────────────────────────────────
// MESSAGE XP HANDLER (called from MessageCreate)
// ─────────────────────────────────────────────

export async function handleMessageXP(message: Message): Promise<void> {
  if (message.author.bot || !message.guild) return;

  const key = `${message.guild.id}:${message.author.id}`;
  const lastTime = xpCooldowns.get(key) ?? 0;
  const now = Date.now();

  if (now - lastTime < XP_COOLDOWN_MS) return;
  xpCooldowns.set(key, now);

  const xpGain = Math.floor(Math.random() * (XP_MAX - XP_MIN + 1)) + XP_MIN;

  try {
    const { leveled, newLevel } = await upsertUserXP(message.guild.id, message.author.id, xpGain);

    if (leveled) {
      // Fetch level channel config
      const cfgRows = await db.select({ levelChannelId: serverConfigTable.levelChannelId })
        .from(serverConfigTable)
        .where(eq(serverConfigTable.guildId, message.guild.id))
        .limit(1);

      const levelChannelId = cfgRows[0]?.levelChannelId;
      const targetChannel = levelChannelId
        ? (message.guild.channels.cache.get(levelChannelId) ?? message.channel)
        : message.channel;

      const embed = new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle("⬆️ Level Up!")
        .setDescription(`${message.author} just reached **Level ${newLevel}**! 🎉`)
        .setThumbnail(message.author.displayAvatarURL({ size: 128 }))
        .setTimestamp();

      if (targetChannel.isSendable()) {
        await targetChannel.send({ embeds: [embed] });
      }
    }
  } catch (err) {
    logger.error({ err, guildId: message.guild.id, userId: message.author.id }, "Error processing message XP");
  }
}

// ─────────────────────────────────────────────
// COMMAND HANDLERS
// ─────────────────────────────────────────────

export async function handleLevelCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }

  const targetUser = interaction.options.getUser("user") ?? interaction.user;
  const row = await getUserRow(interaction.guild.id, targetUser.id);

  if (!row) {
    await interaction.reply({
      content: targetUser.id === interaction.user.id
        ? "You haven't earned any XP yet — start chatting!"
        : `**${targetUser.username}** hasn't earned any XP yet.`,
      ephemeral: true,
    });
    return;
  }

  const { level, currentXP, xpNeeded } = getLevelData(row.xp);
  const bar = progressBar(currentXP, xpNeeded);

  // Rank
  const allUsers = await db.select({ userId: userLevelsTable.userId })
    .from(userLevelsTable)
    .where(eq(userLevelsTable.guildId, interaction.guild.id))
    .orderBy(desc(userLevelsTable.xp));
  const rank = allUsers.findIndex(u => u.userId === targetUser.id) + 1;

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📊 ${targetUser.username}'s Level`)
    .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
    .addFields(
      { name: "Level", value: `**${level}**`, inline: true },
      { name: "Rank", value: `**#${rank}**`, inline: true },
      { name: "Total XP", value: `**${row.xp.toLocaleString()}**`, inline: true },
      { name: "Messages Sent", value: `**${row.totalMessages.toLocaleString()}**`, inline: true },
      { name: `XP Progress (${currentXP}/${xpNeeded})`, value: `\`${bar}\`` },
    )
    .setTimestamp();

  await interaction.reply({ embeds: [embed] });
}

export async function handleGiveXP(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }

  const targetUser = interaction.options.getUser("user", true);
  const amount = interaction.options.getInteger("amount", true);

  if (targetUser.bot) {
    await interaction.reply({ content: "You can't give XP to a bot.", ephemeral: true });
    return;
  }

  try {
    let row = await getUserRow(interaction.guild.id, targetUser.id);
    const oldLevel = row ? getLevelData(row.xp).level : 0;

    if (!row) {
      await db.insert(userLevelsTable).values({
        guildId: interaction.guild.id, userId: targetUser.id,
        xp: Math.max(0, amount), level: 0, totalMessages: 0, updatedAt: new Date(),
      }).onConflictDoNothing();
      row = await getUserRow(interaction.guild.id, targetUser.id);
      if (!row) { await interaction.reply({ content: "Failed to create user record.", ephemeral: true }); return; }
    }

    const newXP = Math.max(0, row.xp + amount);
    const { level: newLevel, currentXP, xpNeeded } = getLevelData(newXP);

    await db.update(userLevelsTable)
      .set({ xp: newXP, level: newLevel, updatedAt: new Date() })
      .where(and(eq(userLevelsTable.guildId, interaction.guild.id), eq(userLevelsTable.userId, targetUser.id)));

    const bar = progressBar(currentXP, xpNeeded);
    const leveled = newLevel > oldLevel;
    const color = amount >= 0 ? 0x57f287 : 0xed4245;
    const sign = amount >= 0 ? "+" : "";

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(`${amount >= 0 ? "⬆️ XP Added" : "⬇️ XP Removed"}`)
      .setThumbnail(targetUser.displayAvatarURL({ size: 128 }))
      .setDescription(`**${targetUser.username}** — ${sign}${amount.toLocaleString()} XP`)
      .addFields(
        { name: "New Total XP", value: `**${newXP.toLocaleString()}**`, inline: true },
        { name: "Level", value: `**${newLevel}**${leveled ? " 🎉 Level up!" : ""}`, inline: true },
        { name: `Progress (${currentXP}/${xpNeeded})`, value: `\`${bar}\`` },
      )
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  } catch (err) {
    logger.error({ err }, "Error in /givexp command");
    await interaction.reply({ content: "Something went wrong updating XP.", ephemeral: true });
  }
}

export async function handleLeaderboard(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }

  const top = await db.select()
    .from(userLevelsTable)
    .where(eq(userLevelsTable.guildId, interaction.guild.id))
    .orderBy(desc(userLevelsTable.xp))
    .limit(10);

  if (top.length === 0) {
    await interaction.reply({ content: "No one has earned XP yet — start chatting!", ephemeral: true });
    return;
  }

  const medals = ["🥇", "🥈", "🥉"];
  const lines = top.map((row, i) => {
    const { level } = getLevelData(row.xp);
    const medal = medals[i] ?? `**${i + 1}.**`;
    return `${medal} <@${row.userId}> — Level **${level}** · ${row.xp.toLocaleString()} XP`;
  });

  const embed = new EmbedBuilder()
    .setColor(0xfee75c)
    .setTitle(`🏆 ${interaction.guild.name} Leaderboard`)
    .setDescription(lines.join("\n"))
    .setThumbnail(interaction.guild.iconURL() ?? null)
    .setTimestamp();

  await interaction.reply({ embeds: [embed] });
}
