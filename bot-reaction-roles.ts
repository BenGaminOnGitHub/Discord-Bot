import { eq, and } from "drizzle-orm";
import { db, reactionRolesTable } from "@workspace/db";
import {
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
  type ChatInputCommandInteraction,
  type MessageReaction,
  type User,
  type PartialMessageReaction,
  type PartialUser,
} from "discord.js";
import { logger } from "./lib/logger";

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────

function normalizeEmoji(raw: string): string {
  const match = raw.match(/<a?:\w+:(\d+)>/);
  return match ? match[1]! : raw.trim();
}

function reactionEmojiKey(reaction: MessageReaction | PartialMessageReaction): string {
  return reaction.emoji.id ?? reaction.emoji.name ?? "";
}

// ─────────────────────────────────────────────
// COMMAND HANDLER
// ─────────────────────────────────────────────

export async function handleReactionRole(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }

  const channel = interaction.options.getChannel("channel", true);
  const emojiRaw = interaction.options.getString("emoji", true);
  const role = interaction.options.getRole("role", true);
  const title = interaction.options.getString("title") ?? "React to get a role!";
  const description = interaction.options.getString("description") ?? `React with ${emojiRaw} to receive the **${role.name}** role.`;

  if (channel.type !== ChannelType.GuildText) {
    await interaction.reply({ content: "Please choose a text channel.", ephemeral: true });
    return;
  }

  const textChannel = interaction.guild.channels.cache.get(channel.id);
  if (!textChannel?.isTextBased()) {
    await interaction.reply({ content: "Couldn't find that channel.", ephemeral: true });
    return;
  }

  const botMember = interaction.guild.members.me;
  if (!botMember) { await interaction.reply({ content: "Bot member not found.", ephemeral: true }); return; }

  const roleObj = interaction.guild.roles.cache.get(role.id);
  if (roleObj && botMember.roles.highest.position <= roleObj.position) {
    await interaction.reply({
      content: `❌ My highest role is below **${role.name}**. Move my role above it in Server Settings → Roles, then try again.`,
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  try {
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(title)
      .setDescription(description)
      .setFooter({ text: `Role: ${role.name}` })
      .setTimestamp();

    const msg = await textChannel.send({ embeds: [embed] });

    try {
      await msg.react(emojiRaw);
    } catch {
      await msg.delete().catch(() => undefined);
      await interaction.editReply(`❌ Couldn't react with **${emojiRaw}**. Make sure it's a valid emoji this server has access to.`);
      return;
    }

    const emojiKey = normalizeEmoji(emojiRaw);

    await db.insert(reactionRolesTable).values({
      guildId: interaction.guild.id,
      channelId: channel.id,
      messageId: msg.id,
      emoji: emojiKey,
      roleId: role.id,
      createdAt: new Date(),
    }).onConflictDoNothing();

    await interaction.editReply(`✅ Reaction role set up in <#${channel.id}>. Users who react with ${emojiRaw} will receive **${role.name}**.`);
  } catch (err) {
    logger.error({ err }, "Error setting up reaction role");
    await interaction.editReply("❌ Something went wrong setting up the reaction role.");
  }
}

// ─────────────────────────────────────────────
// REACTION EVENT HANDLERS
// ─────────────────────────────────────────────

export async function handleReactionAdd(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
): Promise<void> {
  if (user.bot) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (user.partial) await user.fetch();
  } catch (err) {
    logger.error({ err }, "Failed to fetch partial reaction (add)");
    return;
  }

  const guild = reaction.message.guild;
  if (!guild) return;

  const emojiKey = reactionEmojiKey(reaction);
  const rows = await db.select().from(reactionRolesTable)
    .where(and(
      eq(reactionRolesTable.messageId, reaction.message.id),
      eq(reactionRolesTable.emoji, emojiKey),
    ))
    .limit(1);

  if (!rows.length) return;

  const row = rows[0]!;
  try {
    const member = await guild.members.fetch(user.id);
    await member.roles.add(row.roleId);
  } catch (err) {
    logger.error({ err, userId: user.id, roleId: row.roleId }, "Failed to add reaction role");
  }
}

export async function handleReactionRemove(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
): Promise<void> {
  if (user.bot) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (user.partial) await user.fetch();
  } catch (err) {
    logger.error({ err }, "Failed to fetch partial reaction (remove)");
    return;
  }

  const guild = reaction.message.guild;
  if (!guild) return;

  const emojiKey = reactionEmojiKey(reaction);
  const rows = await db.select().from(reactionRolesTable)
    .where(and(
      eq(reactionRolesTable.messageId, reaction.message.id),
      eq(reactionRolesTable.emoji, emojiKey),
    ))
    .limit(1);

  if (!rows.length) return;

  const row = rows[0]!;
  try {
    const member = await guild.members.fetch(user.id);
    await member.roles.remove(row.roleId);
  } catch (err) {
    logger.error({ err, userId: user.id, roleId: row.roleId }, "Failed to remove reaction role");
  }
}
