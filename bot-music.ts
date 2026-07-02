import {
  createAudioPlayer,
  createAudioResource,
  joinVoiceChannel,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  type AudioResource,
} from "@discordjs/voice";
import playdl from "play-dl";
import {
  EmbedBuilder,
  type ChatInputCommandInteraction,
  type TextBasedChannel,
} from "discord.js";
import { logger } from "./lib/logger";

// ─────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────

interface Track {
  title: string;
  url: string;
  duration: string;
  thumbnail: string;
  requestedBy: string;
}

interface GuildQueue {
  tracks: Track[];
  currentTrack: Track | null;
  currentResource: AudioResource | null;
  textChannel: TextBasedChannel;
  voiceChannelId: string;
  volume: number;
  leaveTimeout?: NodeJS.Timeout;
}

// ─────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────

const queues = new Map<string, GuildQueue>();
const players = new Map<string, ReturnType<typeof createAudioPlayer>>();

// ─────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────

function cleanupGuild(guildId: string): void {
  const queue = queues.get(guildId);
  if (queue?.leaveTimeout) clearTimeout(queue.leaveTimeout);
  queues.delete(guildId);
  const player = players.get(guildId);
  if (player) {
    player.stop(true);
    players.delete(guildId);
  }
}

function scheduleDisconnect(guildId: string, delayMs = 30_000): void {
  const queue = queues.get(guildId);
  if (!queue) return;
  if (queue.leaveTimeout) clearTimeout(queue.leaveTimeout);
  queue.leaveTimeout = setTimeout(() => {
    const conn = getVoiceConnection(guildId);
    conn?.destroy();
    cleanupGuild(guildId);
  }, delayMs);
}

function getOrCreatePlayer(guildId: string) {
  if (players.has(guildId)) return players.get(guildId)!;
  const player = createAudioPlayer();
  players.set(guildId, player);

  player.on(AudioPlayerStatus.Idle, () => {
    const queue = queues.get(guildId);
    if (!queue) return;
    queue.currentTrack = null;
    queue.currentResource = null;
    if (queue.tracks.length > 0) {
      void playNext(guildId);
    } else {
      scheduleDisconnect(guildId);
    }
  });

  player.on("error", (err) => {
    logger.error({ err, guildId }, "Audio player error — skipping track");
    const queue = queues.get(guildId);
    if (!queue) return;
    queue.currentTrack = null;
    queue.currentResource = null;
    if (queue.tracks.length > 0) {
      void playNext(guildId);
    } else {
      scheduleDisconnect(guildId);
    }
  });

  return player;
}

async function playNext(guildId: string): Promise<void> {
  const queue = queues.get(guildId);
  if (!queue || queue.tracks.length === 0) {
    scheduleDisconnect(guildId);
    return;
  }

  const track = queue.tracks.shift()!;
  queue.currentTrack = track;
  const player = getOrCreatePlayer(guildId);

  try {
    const source = await playdl.stream(track.url, { quality: 2 });
    const resource = createAudioResource(source.stream, {
      inputType: source.type,
      inlineVolume: true,
    });
    resource.volume?.setVolume(queue.volume / 100);
    queue.currentResource = resource;
    player.play(resource);

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🎵 Now Playing")
      .setDescription(`**[${track.title}](${track.url})**`)
      .addFields(
        { name: "Duration", value: track.duration || "Unknown", inline: true },
        { name: "Requested by", value: track.requestedBy, inline: true },
        { name: "Up next", value: queue.tracks.length > 0 ? `${queue.tracks.length} track${queue.tracks.length !== 1 ? "s" : ""}` : "Nothing", inline: true },
      )
      .setThumbnail(track.thumbnail || null)
      .setTimestamp();

    if (queue.textChannel.isSendable()) {
      await queue.textChannel.send({ embeds: [embed] });
    }
  } catch (err) {
    logger.error({ err, trackTitle: track.title, guildId }, "Failed to stream track");
    queue.currentTrack = null;
    queue.currentResource = null;
    if (queue.textChannel.isSendable()) {
      await queue.textChannel.send(`❌ Failed to play **${track.title}** — skipping.`);
    }
    if (queue.tracks.length > 0) {
      await playNext(guildId);
    } else {
      scheduleDisconnect(guildId);
    }
  }
}

async function resolveTrack(query: string, requestedBy: string): Promise<Track | null> {
  try {
    const isUrl = playdl.yt_validate(query);
    if (isUrl === "video") {
      const info = await playdl.video_info(query);
      const d = info.video_details;
      return {
        title: d.title ?? "Unknown",
        url: d.url,
        duration: d.durationRaw,
        thumbnail: d.thumbnails[0]?.url ?? "",
        requestedBy,
      };
    } else {
      const results = await playdl.search(query, { source: { youtube: "video" }, limit: 1 });
      if (!results.length) return null;
      const v = results[0];
      return {
        title: v.title ?? "Unknown",
        url: v.url,
        duration: v.durationRaw,
        thumbnail: v.thumbnails[0]?.url ?? "",
        requestedBy,
      };
    }
  } catch (err) {
    logger.error({ err, query }, "Error resolving track");
    return null;
  }
}

// ─────────────────────────────────────────────
// COMMAND HANDLERS
// ─────────────────────────────────────────────

export async function handlePlay(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({ content: "Server only.", ephemeral: true });
    return;
  }

  const member = interaction.guild.members.cache.get(interaction.user.id);
  const voiceChannel = member?.voice.channel;

  if (!voiceChannel) {
    await interaction.reply({ content: "🔊 You need to be in a voice channel first.", ephemeral: true });
    return;
  }

  const query = interaction.options.getString("query", true);
  await interaction.deferReply();

  const track = await resolveTrack(query, interaction.user.username);
  if (!track) {
    await interaction.editReply("❌ Couldn't find anything for that search. Try a different query or a YouTube URL.");
    return;
  }

  let queue = queues.get(interaction.guild.id);

  if (!queue) {
    queue = {
      tracks: [],
      currentTrack: null,
      currentResource: null,
      textChannel: interaction.channel!,
      voiceChannelId: voiceChannel.id,
      volume: 50,
    };
    queues.set(interaction.guild.id, queue);

    try {
      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: interaction.guild.id,
        adapterCreator: interaction.guild.voiceAdapterCreator,
      });

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          connection.destroy();
          cleanupGuild(interaction.guild!.id);
        }
      });

      connection.on("error", (err) => {
        logger.error({ err, guildId: interaction.guild!.id }, "Voice connection error");
      });

      const player = getOrCreatePlayer(interaction.guild.id);
      connection.subscribe(player);
    } catch (err) {
      queues.delete(interaction.guild.id);
      logger.error({ err }, "Failed to join voice channel");
      await interaction.editReply("❌ Couldn't join your voice channel. Make sure I have the **Connect** and **Speak** permissions.");
      return;
    }

    queue.tracks.push(track);
    await playNext(interaction.guild.id);

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🎵 Now Playing")
      .setDescription(`**[${track.title}](${track.url})**`)
      .addFields(
        { name: "Duration", value: track.duration || "Unknown", inline: true },
        { name: "Requested by", value: track.requestedBy, inline: true },
      )
      .setThumbnail(track.thumbnail || null)
      .setTimestamp();
    await interaction.editReply({ embeds: [embed] });
  } else {
    if (queue.leaveTimeout) {
      clearTimeout(queue.leaveTimeout);
      queue.leaveTimeout = undefined;
    }
    queue.tracks.push(track);

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle("📋 Added to Queue")
      .setDescription(`**[${track.title}](${track.url})**`)
      .addFields(
        { name: "Duration", value: track.duration || "Unknown", inline: true },
        { name: "Position", value: `#${queue.tracks.length}`, inline: true },
        { name: "Requested by", value: track.requestedBy, inline: true },
      )
      .setThumbnail(track.thumbnail || null)
      .setTimestamp();
    await interaction.editReply({ embeds: [embed] });
  }
}

export async function handleSkip(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const player = players.get(interaction.guild.id);
  const queue = queues.get(interaction.guild.id);
  if (!player || !queue?.currentTrack) {
    await interaction.reply({ content: "Nothing is playing right now.", ephemeral: true });
    return;
  }
  const skipped = queue.currentTrack.title;
  player.stop();
  await interaction.reply(`⏭️ Skipped **${skipped}**.`);
}

export async function handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const queue = queues.get(interaction.guild.id);
  if (!queue) {
    await interaction.reply({ content: "Nothing is playing right now.", ephemeral: true });
    return;
  }
  queue.tracks = [];
  const player = players.get(interaction.guild.id);
  player?.stop(true);
  const conn = getVoiceConnection(interaction.guild.id);
  conn?.destroy();
  cleanupGuild(interaction.guild.id);
  await interaction.reply("⏹️ Stopped playback and cleared the queue.");
}

export async function handleQueue(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const queue = queues.get(interaction.guild.id);
  if (!queue || (!queue.currentTrack && queue.tracks.length === 0)) {
    await interaction.reply({ content: "The queue is empty.", ephemeral: true });
    return;
  }

  const lines: string[] = [];
  if (queue.currentTrack) {
    lines.push(`**Now Playing:**\n🎵 [${queue.currentTrack.title}](${queue.currentTrack.url}) — *${queue.currentTrack.requestedBy}*\n`);
  }
  if (queue.tracks.length > 0) {
    lines.push("**Up Next:**");
    queue.tracks.slice(0, 10).forEach((t, i) => {
      lines.push(`**${i + 1}.** [${t.title}](${t.url}) — *${t.requestedBy}*`);
    });
    if (queue.tracks.length > 10) lines.push(`\n_...and ${queue.tracks.length - 10} more_`);
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🎶 Queue")
    .setDescription(lines.join("\n") || "Queue is empty.")
    .setFooter({ text: `Volume: ${queue.volume}%` })
    .setTimestamp();
  await interaction.reply({ embeds: [embed] });
}

export async function handlePause(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const player = players.get(interaction.guild.id);
  if (!player || player.state.status !== AudioPlayerStatus.Playing) {
    await interaction.reply({ content: "Nothing is playing right now.", ephemeral: true });
    return;
  }
  player.pause();
  await interaction.reply("⏸️ Paused.");
}

export async function handleResume(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const player = players.get(interaction.guild.id);
  if (!player || player.state.status !== AudioPlayerStatus.Paused) {
    await interaction.reply({ content: "Nothing is paused right now.", ephemeral: true });
    return;
  }
  player.unpause();
  await interaction.reply("▶️ Resumed.");
}

export async function handleNowPlaying(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const queue = queues.get(interaction.guild.id);
  if (!queue?.currentTrack) {
    await interaction.reply({ content: "Nothing is playing right now.", ephemeral: true });
    return;
  }
  const t = queue.currentTrack;
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🎵 Now Playing")
    .setDescription(`**[${t.title}](${t.url})**`)
    .addFields(
      { name: "Duration", value: t.duration || "Unknown", inline: true },
      { name: "Requested by", value: t.requestedBy, inline: true },
      { name: "Volume", value: `${queue.volume}%`, inline: true },
      { name: "Up next", value: queue.tracks.length > 0 ? queue.tracks[0]!.title : "Nothing", inline: true },
    )
    .setThumbnail(t.thumbnail || null)
    .setTimestamp();
  await interaction.reply({ embeds: [embed] });
}

export async function handleVolume(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const queue = queues.get(interaction.guild.id);
  if (!queue) {
    await interaction.reply({ content: "Nothing is playing right now.", ephemeral: true });
    return;
  }
  const vol = interaction.options.getInteger("level", true);
  queue.volume = vol;
  queue.currentResource?.volume?.setVolume(vol / 100);
  await interaction.reply(`🔊 Volume set to **${vol}%**.`);
}

export async function handleDisconnect(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) { await interaction.reply({ content: "Server only.", ephemeral: true }); return; }
  const conn = getVoiceConnection(interaction.guild.id);
  if (!conn) {
    await interaction.reply({ content: "I'm not in a voice channel.", ephemeral: true });
    return;
  }
  conn.destroy();
  cleanupGuild(interaction.guild.id);
  await interaction.reply("👋 Disconnected from voice channel.");
}
