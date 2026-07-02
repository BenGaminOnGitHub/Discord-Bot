import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
  type ChatInputCommandInteraction,
  type Guild,
  type TextChannel,
  type GuildMember,
} from "discord.js";
import { eq, and, desc } from "drizzle-orm";
import { db, botSettingsTable, serverConfigTable, warningsTable } from "@workspace/db";
import { logger } from "./lib/logger";
import {
  handlePlay, handleSkip, handleStop, handleQueue,
  handlePause, handleResume, handleNowPlaying, handleVolume, handleDisconnect,
} from "./bot-music";
import { handleMessageXP, handleLevelCommand, handleLeaderboard, handleGiveXP } from "./bot-levels";
import { handleReactionRole, handleReactionAdd, handleReactionRemove } from "./bot-reaction-roles";

// ─────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────

const DEFAULT_PREFIX = "!";
const prefixCache = new Map<string, string>();

const EIGHT_BALL = [
  "It is certain.", "It is decidedly so.", "Without a doubt.",
  "Yes, definitely.", "You may rely on it.", "As I see it, yes.",
  "Most likely.", "Outlook good.", "Yes.", "Signs point to yes.",
  "Reply hazy, try again.", "Ask again later.", "Better not tell you now.",
  "Cannot predict now.", "Concentrate and ask again.",
  "Don't count on it.", "My reply is no.", "My sources say no.",
  "Outlook not so good.", "Very doubtful.",
];

const RATE_LABELS = [
  "Absolutely terrible 🗑️", "Pretty bad 😬", "Not great 😕", "Meh 🤷",
  "Okay I guess 🙂", "Not bad 👍", "Pretty good 😊", "Really good 🔥",
  "Amazing! ⭐", "PERFECT! 💯",
];

const EMBED_COLORS: Record<string, number> = {
  blurple: 0x5865f2,
  green: 0x57f287,
  red: 0xed4245,
  yellow: 0xfee75c,
  orange: 0xff6b2b,
  white: 0xfffffe,
};

const TIMEOUT_DURATIONS: Record<string, number> = {
  "1m": 60_000, "5m": 300_000, "10m": 600_000, "30m": 1_800_000,
  "1h": 3_600_000, "6h": 21_600_000, "12h": 43_200_000,
  "1d": 86_400_000, "1w": 604_800_000,
};

// ─────────────────────────────────────────────
// DATABASE HELPERS
// ─────────────────────────────────────────────

async function getPrefix(guildId: string): Promise<string> {
  const cached = prefixCache.get(guildId);
  if (cached !== undefined) return cached;
  const rows = await db.select({ prefix: botSettingsTable.prefix })
    .from(botSettingsTable).where(eq(botSettingsTable.guildId, guildId)).limit(1);
  const prefix = rows[0]?.prefix ?? DEFAULT_PREFIX;
  prefixCache.set(guildId, prefix);
  return prefix;
}

async function savePrefix(guildId: string, newPrefix: string): Promise<void> {
  await db.insert(botSettingsTable)
    .values({ guildId, prefix: newPrefix, updatedAt: new Date() })
    .onConflictDoUpdate({ target: botSettingsTable.guildId, set: { prefix: newPrefix, updatedAt: new Date() } });
  prefixCache.set(guildId, newPrefix);
}

async function getServerConfig(guildId: string) {
  const rows = await db.select().from(serverConfigTable)
    .where(eq(serverConfigTable.guildId, guildId)).limit(1);
  return rows[0] ?? null;
}

async function upsertServerConfig(guildId: string, updates: Partial<Omit<typeof serverConfigTable.$inferInsert, "guildId">>) {
  await db.insert(serverConfigTable)
    .values({ guildId, ...updates, updatedAt: new Date() })
    .onConflictDoUpdate({ target: serverConfigTable.guildId, set: { ...updates, updatedAt: new Date() } });
}

async function addWarning(guildId: string, userId: string, moderatorId: string, reason: string) {
  await db.insert(warningsTable).values({ guildId, userId, moderatorId, reason, createdAt: new Date() });
}

async function getUserWarnings(guildId: string, userId: string) {
  return await db.select().from(warningsTable)
    .where(and(eq(warningsTable.guildId, guildId), eq(warningsTable.userId, userId)))
    .orderBy(desc(warningsTable.createdAt));
}

// ─────────────────────────────────────────────
// SLASH COMMAND DEFINITIONS
// ─────────────────────────────────────────────

const TEXT_CHANNELS = [
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice,
  ChannelType.GuildStageVoice, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread,
] as const;

const slashCommands = [
  // ── Basic ──
  new SlashCommandBuilder().setName("ping").setDescription("Check if the bot is alive and see latency"),
  new SlashCommandBuilder().setName("hello").setDescription("Get a friendly greeting from the bot"),
  new SlashCommandBuilder().setName("help").setDescription("Show all available commands as a clean embed"),
  new SlashCommandBuilder().setName("rules").setDescription("Show this server's rules"),
  new SlashCommandBuilder().setName("setrules").setDescription("Set the server rules (Admin)")
    .addStringOption(o => o.setName("text").setDescription("The rules text (supports newlines with \\n)").setRequired(true).setMaxLength(4000))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("embed").setDescription("Send a custom embed to this channel (Admin)")
    .addStringOption(o => o.setName("title").setDescription("Embed title").setRequired(true))
    .addStringOption(o => o.setName("description").setDescription("Embed description").setRequired(true).setMaxLength(4000))
    .addStringOption(o => o.setName("color").setDescription("Embed color").addChoices(
      { name: "Blurple", value: "blurple" }, { name: "Green", value: "green" },
      { name: "Red", value: "red" }, { name: "Yellow", value: "yellow" },
      { name: "Orange", value: "orange" }, { name: "White", value: "white" },
    ))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName("announce").setDescription("Post an announcement embed to a channel (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to post in").addChannelTypes(...TEXT_CHANNELS).setRequired(true))
    .addStringOption(o => o.setName("title").setDescription("Announcement title").setRequired(true))
    .addStringOption(o => o.setName("message").setDescription("Announcement body").setRequired(true).setMaxLength(4000))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName("say").setDescription("Send a plain message as the bot (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Target channel").addChannelTypes(...TEXT_CHANNELS).setRequired(true))
    .addStringOption(o => o.setName("message").setDescription("Message to send").setRequired(true).setMaxLength(2000))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName("setprefix").setDescription("Change the message command prefix (Manage Server)")
    .addStringOption(o => o.setName("prefix").setDescription("New prefix (max 5 chars)").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  // ── Mod / Admin ──
  new SlashCommandBuilder().setName("kick").setDescription("Kick a member from the server")
    .addUserOption(o => o.setName("user").setDescription("User to kick").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for kick"))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),
  new SlashCommandBuilder().setName("ban").setDescription("Ban a user from the server")
    .addUserOption(o => o.setName("user").setDescription("User to ban").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for ban"))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder().setName("timeout").setDescription("Timeout a member")
    .addUserOption(o => o.setName("user").setDescription("User to timeout").setRequired(true))
    .addStringOption(o => o.setName("duration").setDescription("Timeout duration").setRequired(true).addChoices(
      { name: "1 minute", value: "1m" }, { name: "5 minutes", value: "5m" },
      { name: "10 minutes", value: "10m" }, { name: "30 minutes", value: "30m" },
      { name: "1 hour", value: "1h" }, { name: "6 hours", value: "6h" },
      { name: "12 hours", value: "12h" }, { name: "1 day", value: "1d" },
      { name: "1 week", value: "1w" },
    ))
    .addStringOption(o => o.setName("reason").setDescription("Reason for timeout"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder().setName("clear").setDescription("Delete messages from this channel (up to 100)")
    .addIntegerOption(o => o.setName("amount").setDescription("Number of messages to delete (1–100)").setRequired(true).setMinValue(1).setMaxValue(100))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName("warn").setDescription("Warn a member and log it")
    .addUserOption(o => o.setName("user").setDescription("User to warn").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for warning").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),
  new SlashCommandBuilder().setName("warnings").setDescription("View a member's warnings")
    .addUserOption(o => o.setName("user").setDescription("User to check").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),

  // ── Fun ──
  new SlashCommandBuilder().setName("meme").setDescription("Get a random meme from Reddit"),
  new SlashCommandBuilder().setName("poll").setDescription("Create a poll with emoji reactions")
    .addStringOption(o => o.setName("question").setDescription("Poll question").setRequired(true))
    .addStringOption(o => o.setName("option1").setDescription("First option").setRequired(true))
    .addStringOption(o => o.setName("option2").setDescription("Second option").setRequired(true))
    .addStringOption(o => o.setName("option3").setDescription("Third option (optional)"))
    .addStringOption(o => o.setName("option4").setDescription("Fourth option (optional)")),
  new SlashCommandBuilder().setName("8ball").setDescription("Ask the magic 8-ball a question")
    .addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true)),
  new SlashCommandBuilder().setName("flip").setDescription("Flip a coin"),
  new SlashCommandBuilder().setName("coinflip").setDescription("Flip a coin"),
  new SlashCommandBuilder().setName("roll").setDescription("Roll a dice")
    .addIntegerOption(o => o.setName("sides").setDescription("Number of sides (default: 6)").setMinValue(2).setMaxValue(1000)),
  new SlashCommandBuilder().setName("rate").setDescription("Rate something out of 10")
    .addStringOption(o => o.setName("thing").setDescription("What to rate").setRequired(true)),
  new SlashCommandBuilder().setName("echo").setDescription("Repeat a message back")
    .addStringOption(o => o.setName("text").setDescription("Text to echo").setRequired(true)),

  // ── Info ──
  new SlashCommandBuilder().setName("userinfo").setDescription("Show info about a user")
    .addUserOption(o => o.setName("user").setDescription("User to look up (defaults to you)")),
  new SlashCommandBuilder().setName("serverinfo").setDescription("Show information about this server"),
  new SlashCommandBuilder().setName("avatar").setDescription("Show a user's avatar")
    .addUserOption(o => o.setName("user").setDescription("User to look up (defaults to you)")),
  new SlashCommandBuilder().setName("roleinfo").setDescription("Show information about a role")
    .addRoleOption(o => o.setName("role").setDescription("Role to inspect").setRequired(true)),
  new SlashCommandBuilder().setName("time").setDescription("Show the current UTC time"),

  // ── Streamer / YouTuber ──
  new SlashCommandBuilder().setName("live").setDescription("Announce you are going live")
    .addStringOption(o => o.setName("url").setDescription("Stream URL (optional)"))
    .addStringOption(o => o.setName("message").setDescription("Custom message (optional)"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("latest").setDescription("Share your latest video")
    .addStringOption(o => o.setName("title").setDescription("Video title").setRequired(true))
    .addStringOption(o => o.setName("url").setDescription("Video URL").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("subcount").setDescription("Show the configured subscriber count"),
  new SlashCommandBuilder().setName("setsubcount").setDescription("Set the subscriber count display (Admin)")
    .addStringOption(o => o.setName("count").setDescription("Subscriber count to display (e.g. 10.4K, 1.2M)").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("schedule").setDescription("Show the stream schedule"),

  // ── Configuration ──
  new SlashCommandBuilder().setName("setschedule").setDescription("Set the stream schedule (Admin)")
    .addStringOption(o => o.setName("text").setDescription("Schedule text").setRequired(true).setMaxLength(1024))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("setwelcome").setDescription("Set the welcome message for new members (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to send welcome messages in").addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addStringOption(o => o.setName("message").setDescription("Welcome message — use {user} for mention, {username} for name, {server} for server name").setRequired(true).setMaxLength(1024))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("disablewelcome").setDescription("Disable welcome messages (Admin)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("setautorole").setDescription("Assign a role automatically to new members (Admin)")
    .addRoleOption(o => o.setName("role").setDescription("Role to assign on join").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("removeautorole").setDescription("Disable auto role on join (Admin)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("setlivechannel").setDescription("Set the default channel for /live announcements (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Channel for live announcements").addChannelTypes(ChannelType.GuildText).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  // ── Music ──
  new SlashCommandBuilder().setName("play").setDescription("Search YouTube and play a song in your voice channel")
    .addStringOption(o => o.setName("query").setDescription("Song name or YouTube URL").setRequired(true)),
  new SlashCommandBuilder().setName("skip").setDescription("Skip the current track"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music and clear the queue"),
  new SlashCommandBuilder().setName("queue").setDescription("Show the current music queue"),
  new SlashCommandBuilder().setName("pause").setDescription("Pause the current track"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume paused playback"),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Show what's currently playing"),
  new SlashCommandBuilder().setName("volume").setDescription("Set the playback volume (1–100)")
    .addIntegerOption(o => o.setName("level").setDescription("Volume level (1–100)").setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName("disconnect").setDescription("Disconnect the bot from the voice channel"),

  // ── Levels ──
  new SlashCommandBuilder().setName("level").setDescription("Show your (or another user's) level and XP")
    .addUserOption(o => o.setName("user").setDescription("User to look up (defaults to you)")),
  new SlashCommandBuilder().setName("leaderboard").setDescription("Show the top 10 members by XP"),
  new SlashCommandBuilder().setName("givexp").setDescription("Add or remove XP from a user (Admin)")
    .addUserOption(o => o.setName("user").setDescription("User to modify").setRequired(true))
    .addIntegerOption(o => o.setName("amount").setDescription("XP to add (use negative to remove)").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("setlevelchannel").setDescription("Set the channel for level-up announcements (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to announce level-ups in").addChannelTypes(ChannelType.GuildText).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  // ── Reaction Roles ──
  new SlashCommandBuilder().setName("reactionrole").setDescription("Post a message where reacting gives a role (Admin)")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to post the message in").addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addStringOption(o => o.setName("emoji").setDescription("Emoji users react with").setRequired(true))
    .addRoleOption(o => o.setName("role").setDescription("Role to give on reaction").setRequired(true))
    .addStringOption(o => o.setName("title").setDescription("Embed title (optional)"))
    .addStringOption(o => o.setName("description").setDescription("Embed description (optional)"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
];

const commandsJSON = slashCommands.map((cmd) => cmd.toJSON());

// ─────────────────────────────────────────────
// COMMAND HANDLERS
// ─────────────────────────────────────────────

async function handleInteraction(interaction: ChatInputCommandInteraction): Promise<void> {
  const { commandName } = interaction;

  switch (commandName) {

    // ── Basic ──────────────────────────────────────
    case "ping": {
      const sent = await interaction.reply({ content: "Pinging...", fetchReply: true });
      const latency = sent.createdTimestamp - interaction.createdTimestamp;
      await interaction.editReply(`Pong! 🏓 Latency: **${latency}ms** | API: **${interaction.client.ws.ping}ms**`);
      break;
    }

    case "hello":
      await interaction.reply(`Hello, **${interaction.user.username}**! 👋 Nice to meet you!`);
      break;

    case "help": {
      const categories: Record<string, { name: string; desc: string }[]> = {
        "📋 Basic": [], "🛡️ Mod / Admin": [], "🎉 Fun": [], "ℹ️ Info": [], "📺 Streamer": [], "⚙️ Config": [],
      };
      const categoryMap: Record<string, string> = {
        ping: "📋 Basic", hello: "📋 Basic", help: "📋 Basic", rules: "📋 Basic", setrules: "📋 Basic",
        embed: "📋 Basic", announce: "📋 Basic", say: "📋 Basic", setprefix: "📋 Basic",
        kick: "🛡️ Mod / Admin", ban: "🛡️ Mod / Admin", timeout: "🛡️ Mod / Admin",
        clear: "🛡️ Mod / Admin", warn: "🛡️ Mod / Admin", warnings: "🛡️ Mod / Admin",
        meme: "🎉 Fun", poll: "🎉 Fun", "8ball": "🎉 Fun", flip: "🎉 Fun", coinflip: "🎉 Fun",
        roll: "🎉 Fun", rate: "🎉 Fun", echo: "🎉 Fun",
        userinfo: "ℹ️ Info", serverinfo: "ℹ️ Info", avatar: "ℹ️ Info", roleinfo: "ℹ️ Info", time: "ℹ️ Info",
        live: "📺 Streamer", latest: "📺 Streamer", subcount: "📺 Streamer", setsubcount: "📺 Streamer", schedule: "📺 Streamer",
        setschedule: "⚙️ Config", setwelcome: "⚙️ Config", disablewelcome: "⚙️ Config",
        setautorole: "⚙️ Config", removeautorole: "⚙️ Config", setlivechannel: "⚙️ Config",
      };
      for (const cmd of slashCommands) {
        const cat = categoryMap[cmd.name] ?? "📋 Basic";
        categories[cat]?.push({ name: `/${cmd.name}`, desc: cmd.description });
      }
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("BenBot — Command List")
        .setDescription("Slash commands available in this server")
        .setTimestamp();
      for (const [cat, cmds] of Object.entries(categories)) {
        if (cmds.length === 0) continue;
        embed.addFields({ name: cat, value: cmds.map(c => `\`${c.name}\` — ${c.desc}`).join("\n"), inline: false });
      }
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "rules": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const cfg = await getServerConfig(interaction.guild.id);
      if (!cfg?.rulesText) {
        await interaction.reply({ content: "No rules have been set yet. An admin can set them with `/setrules`.", ephemeral: true });
        break;
      }
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`📋 ${interaction.guild.name} Rules`).setDescription(cfg.rulesText).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "setrules": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const text = interaction.options.getString("text", true).replace(/\\n/g, "\n");
      await upsertServerConfig(interaction.guild.id, { rulesText: text });
      await interaction.reply({ content: "✅ Server rules have been updated.", ephemeral: true });
      break;
    }

    case "embed": {
      const title = interaction.options.getString("title", true);
      const description = interaction.options.getString("description", true).replace(/\\n/g, "\n");
      const colorKey = interaction.options.getString("color") ?? "blurple";
      const embed = new EmbedBuilder()
        .setColor(EMBED_COLORS[colorKey] ?? 0x5865f2)
        .setTitle(title).setDescription(description).setTimestamp()
        .setFooter({ text: `Posted by ${interaction.user.username}` });
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "announce": {
      const targetCh = interaction.options.getChannel("channel", true) as TextChannel;
      const title = interaction.options.getString("title", true);
      const body = interaction.options.getString("message", true).replace(/\\n/g, "\n");
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`📢 ${title}`).setDescription(body).setTimestamp()
        .setFooter({ text: `Announcement by ${interaction.user.username}` });
      try {
        await targetCh.send({ embeds: [embed] });
        await interaction.reply({ content: `✅ Announcement posted in ${targetCh}.`, ephemeral: true });
      } catch {
        await interaction.reply({ content: `❌ I can't send messages in ${targetCh}. Check my permissions.`, ephemeral: true });
      }
      break;
    }

    case "say": {
      const targetCh = interaction.options.getChannel("channel", true) as TextChannel;
      const msg = interaction.options.getString("message", true);
      try {
        await targetCh.send(msg);
        await interaction.reply({ content: `✅ Message sent in ${targetCh}.`, ephemeral: true });
        logger.info({ adminId: interaction.user.id, channelId: targetCh.id }, "Admin used /say");
      } catch {
        await interaction.reply({ content: `❌ I don't have permission to send messages in ${targetCh}.`, ephemeral: true });
      }
      break;
    }

    case "setprefix": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const newPrefix = interaction.options.getString("prefix", true);
      if (newPrefix.length > 5) { await interaction.reply({ content: "Prefix must be 5 characters or fewer.", ephemeral: true }); break; }
      const old = await getPrefix(interaction.guild.id);
      await savePrefix(interaction.guild.id, newPrefix);
      await interaction.reply(`✅ Prefix changed from \`${old}\` to \`${newPrefix}\`.`);
      break;
    }

    // ── Mod / Admin ──────────────────────────────────────
    case "kick": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const target = interaction.options.getMember("user") as GuildMember | null;
      if (!target) { await interaction.reply({ content: "That user is not in this server.", ephemeral: true }); break; }
      if (target.id === interaction.client.user?.id) { await interaction.reply({ content: "I can't kick myself.", ephemeral: true }); break; }
      if (target.id === interaction.guild.ownerId) { await interaction.reply({ content: "You can't kick the server owner.", ephemeral: true }); break; }
      const reason = interaction.options.getString("reason") ?? "No reason provided";
      try {
        await target.kick(reason);
        await interaction.reply({ embeds: [new EmbedBuilder().setColor(0xed4245).setTitle("👢 Member Kicked").addFields({ name: "User", value: `${target.user.tag} (${target.id})` }, { name: "Reason", value: reason }).setTimestamp()] });
        logger.info({ mod: interaction.user.id, target: target.id, reason }, "Member kicked");
      } catch {
        await interaction.reply({ content: "❌ I don't have permission to kick that user. Check role hierarchy.", ephemeral: true });
      }
      break;
    }

    case "ban": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const targetUser = interaction.options.getUser("user", true);
      if (targetUser.id === interaction.client.user?.id) { await interaction.reply({ content: "I can't ban myself.", ephemeral: true }); break; }
      if (targetUser.id === interaction.guild.ownerId) { await interaction.reply({ content: "You can't ban the server owner.", ephemeral: true }); break; }
      const reason = interaction.options.getString("reason") ?? "No reason provided";
      try {
        await interaction.guild.members.ban(targetUser.id, { reason, deleteMessageSeconds: 604800 });
        await interaction.reply({ embeds: [new EmbedBuilder().setColor(0xed4245).setTitle("🔨 Member Banned").addFields({ name: "User", value: `${targetUser.tag} (${targetUser.id})` }, { name: "Reason", value: reason }).setTimestamp()] });
        logger.info({ mod: interaction.user.id, target: targetUser.id, reason }, "Member banned");
      } catch {
        await interaction.reply({ content: "❌ I don't have permission to ban that user. Check role hierarchy.", ephemeral: true });
      }
      break;
    }

    case "timeout": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const target = interaction.options.getMember("user") as GuildMember | null;
      if (!target) { await interaction.reply({ content: "That user is not in this server.", ephemeral: true }); break; }
      if (target.id === interaction.client.user?.id) { await interaction.reply({ content: "I can't timeout myself.", ephemeral: true }); break; }
      const durationKey = interaction.options.getString("duration", true);
      const durationMs = TIMEOUT_DURATIONS[durationKey] ?? 60_000;
      const reason = interaction.options.getString("reason") ?? "No reason provided";
      try {
        await target.timeout(durationMs, reason);
        const durationLabel = durationKey.replace("m", " min").replace("h", " hr").replace("d", " day").replace("w", " week");
        await interaction.reply({ embeds: [new EmbedBuilder().setColor(0xfee75c).setTitle("⏱️ Member Timed Out").addFields({ name: "User", value: `${target.user.tag} (${target.id})` }, { name: "Duration", value: durationLabel }, { name: "Reason", value: reason }).setTimestamp()] });
        logger.info({ mod: interaction.user.id, target: target.id, duration: durationKey, reason }, "Member timed out");
      } catch {
        await interaction.reply({ content: "❌ I can't timeout that user. Check role hierarchy and permissions.", ephemeral: true });
      }
      break;
    }

    case "clear": {
      const amount = interaction.options.getInteger("amount", true);
      const ch = interaction.channel as TextChannel;
      await interaction.deferReply({ ephemeral: true });
      try {
        const deleted = await ch.bulkDelete(amount, true);
        await interaction.editReply(`✅ Deleted **${deleted.size}** message${deleted.size !== 1 ? "s" : ""}. (Messages older than 14 days are skipped.)`);
        logger.info({ mod: interaction.user.id, channelId: ch.id, requested: amount, deleted: deleted.size }, "Messages cleared");
      } catch {
        await interaction.editReply("❌ Failed to delete messages. I need the **Manage Messages** permission.");
      }
      break;
    }

    case "warn": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const target = interaction.options.getUser("user", true);
      const reason = interaction.options.getString("reason", true);
      await addWarning(interaction.guild.id, target.id, interaction.user.id, reason);
      const allWarns = await getUserWarnings(interaction.guild.id, target.id);
      await interaction.reply({ embeds: [new EmbedBuilder().setColor(0xfee75c).setTitle("⚠️ Warning Issued").addFields({ name: "User", value: `${target.tag} (${target.id})` }, { name: "Reason", value: reason }, { name: "Total Warnings", value: `${allWarns.length}` }).setFooter({ text: `Issued by ${interaction.user.username}` }).setTimestamp()] });
      try { await target.send(`⚠️ You received a warning in **${interaction.guild.name}**.\n**Reason:** ${reason}\n**Total warnings:** ${allWarns.length}`); } catch { /* DMs disabled */ }
      break;
    }

    case "warnings": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const target = interaction.options.getUser("user", true);
      const warns = await getUserWarnings(interaction.guild.id, target.id);
      if (warns.length === 0) {
        await interaction.reply({ embeds: [new EmbedBuilder().setColor(0x57f287).setTitle(`Warnings for ${target.username}`).setDescription("This user has no warnings. ✅").setTimestamp()] });
        break;
      }
      const list = warns.slice(0, 10).map((w, i) => `**${i + 1}.** ${w.reason}\n_<t:${Math.floor(w.createdAt.getTime() / 1000)}:R> by <@${w.moderatorId}>_`).join("\n\n");
      await interaction.reply({ embeds: [new EmbedBuilder().setColor(0xfee75c).setTitle(`⚠️ Warnings for ${target.username}`).setDescription(list).setFooter({ text: `${warns.length} total warning${warns.length !== 1 ? "s" : ""}` }).setTimestamp()] });
      break;
    }

    // ── Fun ──────────────────────────────────────
    case "meme": {
      await interaction.deferReply();
      try {
        const res = await fetch("https://meme-api.com/gimme");
        const data = await res.json() as { title: string; url: string; postLink: string; subreddit: string; ups: number; nsfw: boolean };
        if (data.nsfw) { await interaction.editReply("That meme was NSFW — try again!"); break; }
        const embed = new EmbedBuilder()
          .setColor(0xff6b2b).setTitle(data.title).setURL(data.postLink).setImage(data.url)
          .setFooter({ text: `r/${data.subreddit} · 👍 ${data.ups}` });
        await interaction.editReply({ embeds: [embed] });
      } catch {
        await interaction.editReply("❌ Couldn't fetch a meme right now. Try again in a moment!");
      }
      break;
    }

    case "poll": {
      const question = interaction.options.getString("question", true);
      const opts = [
        interaction.options.getString("option1", true),
        interaction.options.getString("option2", true),
        interaction.options.getString("option3"),
        interaction.options.getString("option4"),
      ].filter(Boolean) as string[];
      const EMOJIS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣"];
      const optionLines = opts.map((o, i) => `${EMOJIS[i]} ${o}`).join("\n");
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`📊 ${question}`).setDescription(optionLines)
        .setFooter({ text: `Poll by ${interaction.user.username}` }).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      const msg = await interaction.fetchReply();
      for (let i = 0; i < opts.length; i++) {
        await msg.react(EMOJIS[i]!);
      }
      break;
    }

    case "8ball": {
      const question = interaction.options.getString("question", true);
      const answer = EIGHT_BALL[Math.floor(Math.random() * EIGHT_BALL.length)]!;
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle("🎱 Magic 8-Ball")
        .addFields({ name: "Question", value: question }, { name: "Answer", value: answer });
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "flip":
    case "coinflip":
      await interaction.reply(`🪙 Coin flip: **${Math.random() < 0.5 ? "Heads" : "Tails"}**`);
      break;

    case "roll": {
      const sides = interaction.options.getInteger("sides") ?? 6;
      await interaction.reply(`🎲 You rolled a **${Math.floor(Math.random() * sides) + 1}** (d${sides})`);
      break;
    }

    case "rate": {
      const thing = interaction.options.getString("thing", true);
      const score = Math.floor(Math.random() * 10);
      const label = RATE_LABELS[score]!;
      const embed = new EmbedBuilder()
        .setColor(0xff6b2b).setTitle(`Rating: ${thing}`)
        .setDescription(`**${score}/10** — ${label}`);
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "echo":
      await interaction.reply(interaction.options.getString("text", true));
      break;

    // ── Info ──────────────────────────────────────
    case "userinfo": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const targetUser = interaction.options.getUser("user") ?? interaction.user;
      let member: GuildMember | null = null;
      try { member = await interaction.guild.members.fetch(targetUser.id); } catch { /* not in guild */ }
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`👤 ${targetUser.username}`)
        .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
        .addFields(
          { name: "User ID", value: targetUser.id, inline: true },
          { name: "Account Created", value: `<t:${Math.floor(targetUser.createdTimestamp / 1000)}:R>`, inline: true },
        );
      if (member) {
        const joinedAt = member.joinedAt ? `<t:${Math.floor(member.joinedAt.getTime() / 1000)}:R>` : "Unknown";
        const roles = member.roles.cache.filter(r => r.id !== interaction.guild!.id).sort((a, b) => b.position - a.position);
        embed.addFields(
          { name: "Joined Server", value: joinedAt, inline: true },
          { name: "Display Name", value: member.displayName, inline: true },
          { name: `Roles (${roles.size})`, value: roles.size ? roles.first(10)!.map(r => `<@&${r.id}>`).join(" ") : "None", inline: false },
        );
      }
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "serverinfo": {
      const guild = interaction.guild;
      if (!guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`🏠 ${guild.name}`).setThumbnail(guild.iconURL() ?? null)
        .addFields(
          { name: "Server ID", value: guild.id, inline: true },
          { name: "Members", value: `${guild.memberCount}`, inline: true },
          { name: "Created", value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`, inline: true },
          { name: "Owner", value: `<@${guild.ownerId}>`, inline: true },
          { name: "Locale", value: guild.preferredLocale, inline: true },
          { name: "Channels", value: `${guild.channels.cache.size}`, inline: true },
          { name: "Roles", value: `${guild.roles.cache.size}`, inline: true },
          { name: "Boosts", value: `${guild.premiumSubscriptionCount ?? 0}`, inline: true },
        ).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "avatar": {
      const targetUser = interaction.options.getUser("user") ?? interaction.user;
      const url = targetUser.displayAvatarURL({ size: 512, extension: "png" });
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle(`🖼️ ${targetUser.username}'s Avatar`).setImage(url)
        .setURL(url);
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "roleinfo": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const role = interaction.options.getRole("role", true);
      const memberCount = interaction.guild.members.cache.filter(m => m.roles.cache.has(role.id)).size;
      const embed = new EmbedBuilder()
        .setColor(role.color || 0x5865f2).setTitle(`🏷️ Role: ${role.name}`)
        .addFields(
          { name: "ID", value: role.id, inline: true },
          { name: "Color", value: "hexColor" in role ? role.hexColor : `#${role.color.toString(16).padStart(6, "0")}`, inline: true },
          { name: "Position", value: `${role.position}`, inline: true },
          { name: "Members", value: `${memberCount}`, inline: true },
          { name: "Mentionable", value: role.mentionable ? "Yes" : "No", inline: true },
          { name: "Hoisted", value: role.hoist ? "Yes" : "No", inline: true },
        ).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "time":
      await interaction.reply(`🕐 Current UTC time: **${new Date().toUTCString()}**`);
      break;

    // ── Streamer / YouTuber ──────────────────────────────────────
    case "live": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const streamUrl = interaction.options.getString("url");
      const customMsg = interaction.options.getString("message") ?? "is now **LIVE**! Come join!";
      const cfg = await getServerConfig(interaction.guild.id);
      const embed = new EmbedBuilder()
        .setColor(0xed4245).setTitle("🔴 LIVE NOW!")
        .setDescription(`**${interaction.guild.name}** ${customMsg}`)
        .setThumbnail(interaction.guild.iconURL() ?? null)
        .setTimestamp();
      if (streamUrl) embed.addFields({ name: "📡 Watch Here", value: streamUrl });
      embed.setFooter({ text: `Posted by ${interaction.user.username}` });
      try {
        if (cfg?.liveChannelId) {
          const liveCh = interaction.guild.channels.cache.get(cfg.liveChannelId) as TextChannel | undefined;
          if (liveCh) {
            await liveCh.send({ embeds: [embed] });
            await interaction.reply({ content: `✅ Live announcement posted in ${liveCh}.`, ephemeral: true });
            break;
          }
        }
        await interaction.reply({ embeds: [embed] });
      } catch {
        await interaction.reply({ embeds: [embed] });
      }
      break;
    }

    case "latest": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const title = interaction.options.getString("title", true);
      const url = interaction.options.getString("url", true);
      const embed = new EmbedBuilder()
        .setColor(0xed4245).setTitle("📹 New Video!")
        .setDescription(`**[${title}](${url})**\n\nGo check it out!`)
        .setThumbnail(interaction.guild.iconURL() ?? null)
        .setFooter({ text: `Posted by ${interaction.user.username}` }).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "subcount": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const cfg = await getServerConfig(interaction.guild.id);
      if (!cfg?.subscriberCount) {
        await interaction.reply({ content: "No subscriber count has been set. An admin can configure it with `/setsubcount`.", ephemeral: true });
        break;
      }
      const embed = new EmbedBuilder()
        .setColor(0xed4245).setTitle("📊 Subscriber Count")
        .setDescription(`**${cfg.subscriberCount}** subscribers`)
        .setThumbnail(interaction.guild.iconURL() ?? null).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    case "setsubcount": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const count = interaction.options.getString("count", true);
      await upsertServerConfig(interaction.guild.id, { subscriberCount: count });
      await interaction.reply({ content: `✅ Subscriber count set to **${count}**.`, ephemeral: true });
      break;
    }

    case "schedule": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const cfg = await getServerConfig(interaction.guild.id);
      if (!cfg?.streamSchedule) {
        await interaction.reply({ content: "No stream schedule has been set. An admin can set it with `/setschedule`.", ephemeral: true });
        break;
      }
      const embed = new EmbedBuilder()
        .setColor(0x5865f2).setTitle("📅 Stream Schedule")
        .setDescription(cfg.streamSchedule).setTimestamp();
      await interaction.reply({ embeds: [embed] });
      break;
    }

    // ── Configuration ──────────────────────────────────────
    case "setschedule": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const text = interaction.options.getString("text", true).replace(/\\n/g, "\n");
      await upsertServerConfig(interaction.guild.id, { streamSchedule: text });
      await interaction.reply({ content: "✅ Stream schedule updated.", ephemeral: true });
      break;
    }

    case "setwelcome": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const ch = interaction.options.getChannel("channel", true);
      const msg = interaction.options.getString("message", true);
      await upsertServerConfig(interaction.guild.id, { welcomeChannelId: ch.id, welcomeMessage: msg });
      await interaction.reply({ content: `✅ Welcome messages will be sent in <#${ch.id}>.\n**Preview:** ${msg.replace("{user}", `@${interaction.user.username}`).replace("{username}", interaction.user.username).replace("{server}", interaction.guild.name)}`, ephemeral: true });
      break;
    }

    case "disablewelcome": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      await upsertServerConfig(interaction.guild.id, { welcomeChannelId: null, welcomeMessage: null });
      await interaction.reply({ content: "✅ Welcome messages disabled.", ephemeral: true });
      break;
    }

    case "setautorole": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const role = interaction.options.getRole("role", true);
      await upsertServerConfig(interaction.guild.id, { autoRoleId: role.id });
      await interaction.reply({ content: `✅ Auto role set to **${role.name}**. New members will receive this role when they join.`, ephemeral: true });
      break;
    }

    case "removeautorole": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      await upsertServerConfig(interaction.guild.id, { autoRoleId: null });
      await interaction.reply({ content: "✅ Auto role disabled.", ephemeral: true });
      break;
    }

    case "setlivechannel": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const ch = interaction.options.getChannel("channel", true);
      await upsertServerConfig(interaction.guild.id, { liveChannelId: ch.id });
      await interaction.reply({ content: `✅ Live announcements will be posted in <#${ch.id}>.`, ephemeral: true });
      break;
    }

    // ── Music ──────────────────────────────────────
    case "play": await handlePlay(interaction); break;
    case "skip": await handleSkip(interaction); break;
    case "stop": await handleStop(interaction); break;
    case "queue": await handleQueue(interaction); break;
    case "pause": await handlePause(interaction); break;
    case "resume": await handleResume(interaction); break;
    case "nowplaying": await handleNowPlaying(interaction); break;
    case "volume": await handleVolume(interaction); break;
    case "disconnect": await handleDisconnect(interaction); break;

    // ── Levels ──────────────────────────────────────
    case "level": await handleLevelCommand(interaction); break;
    case "leaderboard": await handleLeaderboard(interaction); break;
    case "givexp": await handleGiveXP(interaction); break;

    case "reactionrole": await handleReactionRole(interaction); break;

    case "setlevelchannel": {
      if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); break; }
      const ch = interaction.options.getChannel("channel", true);
      await upsertServerConfig(interaction.guild.id, { levelChannelId: ch.id });
      await interaction.reply({ content: `✅ Level-up announcements will be posted in <#${ch.id}>.`, ephemeral: true });
      break;
    }

    default:
      await interaction.reply({ content: "Unknown command.", ephemeral: true });
  }
}

// ─────────────────────────────────────────────
// AUTO-EVENTS: Welcome message & Auto-role
// ─────────────────────────────────────────────

async function handleGuildMemberAdd(member: GuildMember): Promise<void> {
  try {
    const cfg = await getServerConfig(member.guild.id);
    if (!cfg) return;

    // Welcome message
    if (cfg.welcomeChannelId && cfg.welcomeMessage) {
      const welcomeCh = member.guild.channels.cache.get(cfg.welcomeChannelId) as TextChannel | undefined;
      if (welcomeCh) {
        const msg = cfg.welcomeMessage
          .replace(/{user}/g, `<@${member.id}>`)
          .replace(/{username}/g, member.user.username)
          .replace(/{server}/g, member.guild.name);
        const embed = new EmbedBuilder()
          .setColor(0x57f287).setTitle(`👋 Welcome to ${member.guild.name}!`)
          .setDescription(msg).setThumbnail(member.user.displayAvatarURL({ size: 256 })).setTimestamp();
        await welcomeCh.send({ embeds: [embed] });
      }
    }

    // Auto role
    if (cfg.autoRoleId) {
      const role = member.guild.roles.cache.get(cfg.autoRoleId);
      if (role) {
        await member.roles.add(role, "Auto role on join");
        logger.info({ guildId: member.guild.id, userId: member.id, roleId: role.id }, "Auto role assigned");
      }
    }
  } catch (err) {
    logger.error({ err, guildId: member.guild.id, userId: member.id }, "Error in GuildMemberAdd handler");
  }
}

// ─────────────────────────────────────────────
// COMMAND REGISTRATION
// ─────────────────────────────────────────────

async function registerCommandsForGuild(rest: REST, applicationId: string, guild: Guild): Promise<void> {
  try {
    await rest.put(Routes.applicationGuildCommands(applicationId, guild.id), { body: commandsJSON });
    logger.info({ guildId: guild.id, guildName: guild.name, count: commandsJSON.length }, "Slash commands registered");
  } catch (err) {
    logger.error({ err, guildId: guild.id }, "Failed to register slash commands for guild");
  }
}

// ─────────────────────────────────────────────
// BOT STARTUP
// ─────────────────────────────────────────────

export function startBot(): void {
  const token = process.env["DISCORD_BOT_TOKEN"];
  if (!token) {
    logger.warn("DISCORD_BOT_TOKEN not set — Discord bot will not start");
    return;
  }

  const rest = new REST().setToken(token);

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction],
  });

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info({ tag: readyClient.user.tag }, "Discord bot is online");
    const applicationId = readyClient.user.id;
    await Promise.all(readyClient.guilds.cache.map(g => registerCommandsForGuild(rest, applicationId, g)));
  });

  client.on(Events.GuildCreate, async (guild) => {
    const applicationId = client.user?.id;
    if (!applicationId) return;
    await registerCommandsForGuild(rest, applicationId, guild);
  });

  client.on(Events.GuildMemberAdd, handleGuildMemberAdd);

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    try {
      await handleInteraction(interaction);
    } catch (err) {
      logger.error({ err, command: interaction.commandName }, "Error handling interaction");
      const reply = { content: "An error occurred while running that command.", ephemeral: true };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(reply);
      } else {
        await interaction.reply(reply);
      }
    }
  });

  client.on(Events.MessageReactionAdd, async (reaction, user) => {
    void handleReactionAdd(reaction, user);
  });

  client.on(Events.MessageReactionRemove, async (reaction, user) => {
    void handleReactionRemove(reaction, user);
  });

  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot) return;
    // Award XP for every message (has its own 60s cooldown internally)
    void handleMessageXP(message);
    const guildId = message.guild?.id ?? "dm";
    const prefix = await getPrefix(guildId);
    if (!message.content.startsWith(prefix)) return;
    const [rawCommand] = message.content.slice(prefix.length).trim().split(/\s+/);
    const commandName = rawCommand?.toLowerCase();
    if (!commandName) return;
    if (commandName === "ping") {
      await message.reply(`Pong! 🏓 Latency: **${Date.now() - message.createdTimestamp}ms**`);
    } else {
      await message.reply("Try using slash commands — type `/` to see all available commands!");
    }
  });

  // Prevent unhandled WebSocket / network errors from crashing the process
  client.on(Events.Error, (err) => {
    logger.error({ err }, "Discord client error — bot will attempt to reconnect automatically");
  });

  // Catch-all for any other unhandled rejections
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled promise rejection");
  });

  client.login(token).catch((err) => {
    logger.error({ err }, "Failed to log in to Discord");
  });
}
