import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  PermissionFlagsBits,
  type GuildMember,
  type NewsChannel,
  type TextChannel
} from "discord.js";

type EmbedButtonPayload = {
  type?:
    | "role"
    | "link"
    | "channel";
  id?: string;
  label?: string;
  emoji?: string;
  roleId?: string;
  roleName?: string;
  url?: string;
  channelId?: string;
  channelName?: string;
};

type EmbedPayload = {
  deliveryMode?: "server" | "user";
  showServerAuthor?: boolean;
  deliveryIdentity?: {
    userId?: string;
    username?: string;
    displayName?: string;
    avatarUrl?: string | null;
  };
  content?: string;
  title?: string;
  description?: string;
  color?: string | number;
  image?: string;
  thumbnail?: string;
  footer?: string;
  author?: string;
  authorIcon?: string;
  fields?: Array<{ name?: string; value?: string; inline?: boolean }>;
  timestamp?: boolean;
  mentions?: string[];
  mentionUsers?: string[];
  reactions?: string[];
  embedButtons?: EmbedButtonPayload[];

  // Compatibilidad con publicaciones antiguas.
  roleButtons?: EmbedButtonPayload[];
};

type EmbedAction = {
  id: string;
  guildId: string;
  actorId: string | null;
  channelId: string;
  payload: EmbedPayload;
  status: string;
};

type PendingActionsResponse = {
  success: boolean;
  data?: EmbedAction[];
};

type WorkerOptions = {
  apiBaseUrl: string;
  heartbeatSecret: string;
  intervalMs?: number;
};

const ROLE_BUTTON_PREFIX =
  "vexen_embed_role:";

function apiHeaders(
  heartbeatSecret: string
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization:
      `Bearer ${heartbeatSecret}`
  };
}

async function markProcessing(
  apiBaseUrl: string,
  heartbeatSecret: string,
  actionId: string
): Promise<boolean> {
  const response =
    await fetch(
      `${apiBaseUrl}/api/bot/embed-actions/${actionId}/processing`,
      {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers:
          apiHeaders(
            heartbeatSecret
          ),
        body: JSON.stringify({})
      }
    );

  if(response.status===409 || response.status===403)return false;
  if(!response.ok)throw new Error(`No se pudo reclamar embed_action ${actionId}: ${response.status}`);
  return true;
}

async function markCompleted(
  apiBaseUrl: string,
  heartbeatSecret: string,
  actionId: string,
  messageId: string
): Promise<void> {
  const response =
    await fetch(
      `${apiBaseUrl}/api/bot/embed-actions/${actionId}/completed`,
      {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers:
          apiHeaders(
            heartbeatSecret
          ),
        body: JSON.stringify({
          messageId
        })
      }
    );

  if (!response.ok) {
    throw new Error(`No se pudo confirmar embed_action ${actionId}: ${response.status}`);
  }
}

async function markFailed(
  apiBaseUrl: string,
  heartbeatSecret: string,
  actionId: string,
  error: unknown
): Promise<void> {
  const message =
    error instanceof Error
      ? error.message
      : String(error);

  const response =
    await fetch(
      `${apiBaseUrl}/api/bot/embed-actions/${actionId}/failed`,
      {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers:
          apiHeaders(
            heartbeatSecret
          ),
        body: JSON.stringify({
          error: message
        })
      }
    );

  if (!response.ok) {
    console.error(
      `[VEXEN] No se pudo marcar embed_action ${actionId} como fallida: ${response.status}`
    );
  }
}

function parseColor(
  value: string | number | undefined
): number | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffffff
  ) {
    return value;
  }

  if (
    typeof value !== "string"
  ) {
    return null;
  }

  const cleaned =
    value
      .trim()
      .replace(/^#/, "");

  if (
    !/^[0-9a-fA-F]{6}$/.test(
      cleaned
    )
  ) {
    return null;
  }

  return Number.parseInt(
    cleaned,
    16
  );
}

function cleanText(
  value: unknown,
  maxLength: number
): string | null {
  if (
    typeof value !== "string"
  ) {
    return null;
  }

  const text =
    value.trim();

  if (!text) {
    return null;
  }

  return text.slice(
    0,
    maxLength
  );
}

function decodeDataImage(
  value: string,
  fallbackName: string
): {
  attachment: AttachmentBuilder;
  url: string;
} | null {
  const match =
    value.match(
      /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/
    );

  if (!match) {
    return null;
  }

  const mimeType =
    match[1] ?? "";

  const base64 =
    match[2] ?? "";

  if (!mimeType || !base64) {
    return null;
  }

  const extension =
    mimeType.includes("png")
      ? "png"
      : mimeType.includes("gif")
        ? "gif"
        : mimeType.includes("webp")
          ? "webp"
          : "jpg";

  const filename =
    `${fallbackName}.${extension}`;

  const buffer =
    Buffer.from(
      base64,
      "base64"
    );

  return {
    attachment:
      new AttachmentBuilder(
        buffer,
        {
          name: filename
        }
      ),
    url:
      `attachment://${filename}`
  };
}

function buildEmbedButtonRows(
  buttons:
    EmbedButtonPayload[] | undefined,
  guildId: string
): ActionRowBuilder<ButtonBuilder>[] {
  if (
    !Array.isArray(buttons) ||
    buttons.length === 0
  ) {
    return [];
  }

  const validButtons =
    buttons
      .filter((button) => {
        const label =
          cleanText(
            button.label,
            80
          );

        if (!label) {
          return false;
        }

        const type =
          button.type ?? "role";

        if (type === "role") {
          return (
            typeof button.roleId ===
              "string" &&
            /^\d{16,20}$/.test(
              button.roleId
            )
          );
        }

        if (type === "channel") {
          return (
            typeof button.channelId ===
              "string" &&
            /^\d{16,20}$/.test(
              button.channelId
            )
          );
        }

        if (type === "link") {
          if (
            typeof button.url !==
            "string"
          ) {
            return false;
          }

          try {
            const url =
              new URL(
                button.url.trim()
              );

            return (
              url.protocol ===
                "https:" ||
              url.protocol ===
                "http:"
            );
          } catch {
            return false;
          }
        }

        return false;
      })
      .slice(0, 25);

  const rows:
    ActionRowBuilder<ButtonBuilder>[] =
      [];

  for (
    let index = 0;
    index < validButtons.length;
    index += 5
  ) {
    const chunk =
      validButtons.slice(
        index,
        index + 5
      );

    const row =
      new ActionRowBuilder<ButtonBuilder>();

    for (
      const button of chunk
    ) {
      const type =
        button.type ?? "role";

      const component =
        new ButtonBuilder()
          .setLabel(
            cleanText(
              button.label,
              80
            )!
          );

      if (type === "role") {
        component
          .setCustomId(
            ROLE_BUTTON_PREFIX +
            button.roleId
          )
          .setStyle(
            ButtonStyle.Secondary
          );
      }

      if (type === "link") {
        component
          .setURL(
            button.url!.trim()
          )
          .setStyle(
            ButtonStyle.Link
          );
      }

      if (type === "channel") {
        component
          .setURL(
            `https://discord.com/channels/${guildId}/${button.channelId}`
          )
          .setStyle(
            ButtonStyle.Link
          );
      }

      const emoji =
        cleanText(
          button.emoji,
          50
        );

      if (emoji) {
        try {
          component.setEmoji(
            emoji
          );
        } catch {
          // Emoji inválido:
          // publicamos sin emoji.
        }
      }

      row.addComponents(
        component
      );
    }

    rows.push(row);
  }

  return rows;
}

async function executeEmbedAction(
  client: Client,
  action: EmbedAction
): Promise<string> {
  const guild =
    client.guilds.cache.get(
      action.guildId
    ) ??
    await client.guilds.fetch(
      action.guildId
    );

  const channel =
    guild.channels.cache.get(
      action.channelId
    ) ??
    await guild.channels.fetch(
      action.channelId
    );

  if (!channel) {
    throw new Error(
      "El canal de destino ya no existe."
    );
  }

  if (
    channel.type !==
      ChannelType.GuildText &&
    channel.type !==
      ChannelType.GuildAnnouncement
  ) {
    throw new Error(
      "El canal seleccionado no admite publicaciones de VEXEN."
    );
  }

  const sendChannel =
    channel as
      TextChannel |
      NewsChannel;

  const botMember =
    guild.members.me ??
    await guild.members.fetchMe();

  const permissions =
    sendChannel.permissionsFor(
      botMember
    );

  if (
    !permissions?.has(
      PermissionFlagsBits.ViewChannel
    ) ||
    !permissions.has(
      PermissionFlagsBits.SendMessages
    )
  ) {
    throw new Error(
      "VEXEN no tiene permiso para ver o enviar mensajes en ese canal."
    );
  }

  if (
    !permissions.has(
      PermissionFlagsBits.EmbedLinks
    )
  ) {
    throw new Error(
      "VEXEN no tiene el permiso Insertar enlaces en ese canal."
    );
  }

  const payload =
    action.payload ?? {};

  const embed =
    new EmbedBuilder();

  const title =
    cleanText(
      payload.title,
      256
    );

  const description =
    cleanText(
      payload.description,
      4096
    );

  const footer =
    cleanText(
      payload.footer,
      2048
    );

  const color =
    parseColor(
      payload.color
    );

  if (title) {
    embed.setTitle(title);
  }

  if (description) {
    embed.setDescription(
      description
    );
  }

  if (footer) {
    embed.setFooter({
      text: footer
    });
  }

  if (color !== null) {
    embed.setColor(color);
  }

  if (payload.timestamp) {
    embed.setTimestamp();
  }

  const deliveryMode =
    payload.deliveryMode === "user"
      ? "user"
      : "server";

  let deliveryName: string | null = null;
  let deliveryAvatar: string | undefined;

  if (deliveryMode === "user") {
    if (!action.actorId) {
      throw new Error("La publicación como Usuario no contiene un Staff autenticado.");
    }

    // Igual que Tickets: priorizamos la identidad sellada por la API
    // desde la sesión autenticada de CONTROL. No se confía en campos
    // de identidad enviados directamente por el Desktop.
    const trustedIdentity =
      payload.deliveryIdentity?.userId === action.actorId
        ? payload.deliveryIdentity
        : null;

    if (trustedIdentity) {
      deliveryName =
        cleanText(trustedIdentity.displayName, 80) ??
        cleanText(trustedIdentity.username, 80) ??
        "VEXEN Staff";

      deliveryAvatar =
        cleanText(trustedIdentity.avatarUrl, 2048) ??
        undefined;
    } else {
      const actor =
        guild.members.cache.get(action.actorId) ??
        await guild.members.fetch(action.actorId);

      deliveryName = actor.displayName.slice(0, 80);
      deliveryAvatar = actor.displayAvatarURL({ size: 256 });
    }
  } else if (payload.showServerAuthor !== false) {
    // Compatibilidad: publicaciones antiguas que no incluyen la opción
    // mantienen la identidad del servidor como autor.
    const guildIcon = guild.iconURL();
    embed.setAuthor({
      name: guild.name,
      ...(guildIcon ? { iconURL: guildIcon } : {})
    });
  } else {
    const customAuthor = cleanText(payload.author, 256);
    const customAuthorIcon = cleanText(payload.authorIcon, 2048) ?? undefined;
    if (customAuthor) {
      embed.setAuthor({ name: customAuthor, ...(customAuthorIcon ? { iconURL: customAuthorIcon } : {}) });
    }
  }

  const fields = Array.isArray(payload.fields) ? payload.fields.slice(0, 25) : [];
  for (const field of fields) {
    const name = cleanText(field?.name, 256);
    const value = cleanText(field?.value, 1024);
    if (name && value) embed.addFields({ name, value, inline: Boolean(field?.inline) });
  }

  const files:
    AttachmentBuilder[] =
      [];

  if (
    typeof payload.image ===
      "string" &&
    payload.image.trim()
  ) {
    const image =
      payload.image.trim();

    if (
      image.startsWith(
        "data:image/"
      )
    ) {
      const decoded =
        decodeDataImage(
          image,
          `embed-image-${action.id}`
        );

      if (decoded) {
        files.push(
          decoded.attachment
        );

        embed.setImage(
          decoded.url
        );
      }
    } else {
      try {
        embed.setImage(image);
      } catch {
        throw new Error(
          "La URL de la imagen principal no es válida."
        );
      }
    }
  }

  if (
    typeof payload.thumbnail ===
      "string" &&
    payload.thumbnail.trim()
  ) {
    const thumbnail =
      payload.thumbnail.trim();

    if (
      thumbnail.startsWith(
        "data:image/"
      )
    ) {
      const decoded =
        decodeDataImage(
          thumbnail,
          `embed-thumbnail-${action.id}`
        );

      if (decoded) {
        files.push(
          decoded.attachment
        );

        embed.setThumbnail(
          decoded.url
        );
      }
    } else {
      try {
        embed.setThumbnail(
          thumbnail
        );
      } catch {
        throw new Error(
          "La URL de la miniatura no es válida."
        );
      }
    }
  }

  const mentionIds =
    Array.isArray(
      payload.mentions
    )
      ? payload.mentions.filter(
          (value): value is string =>
            typeof value ===
              "string"
        )
      : [];

  const roleMentionIds =
    mentionIds.filter(
      (value) =>
        /^\d{16,20}$/.test(
          value
        )
    );

  const userMentionIds = Array.isArray(payload.mentionUsers)
    ? payload.mentionUsers.filter((value): value is string => typeof value === "string" && /^\d{16,20}$/.test(value))
    : [];

  const mentionEveryone =
    mentionIds.includes(
      "everyone"
    );

  const mentionHere =
    mentionIds.includes(
      "here"
    );

  const mentionContent: string[] =
    [];

  if (mentionEveryone) {
    mentionContent.push(
      "@everyone"
    );
  }

  if (mentionHere) {
    mentionContent.push(
      "@here"
    );
  }

  for (
    const roleId of roleMentionIds
  ) {
    mentionContent.push(
      `<@&${roleId}>`
    );
  }

  for (const userId of userMentionIds) {
    mentionContent.push(`<@${userId}>`);
  }

  const customContent =
    cleanText(
      payload.content,
      2000
    );

  const contentParts =
    [
      customContent,
      mentionContent.join(" ")
    ]
      .filter(
        (value):
          value is string =>
            Boolean(value)
      );

  const components =
    buildEmbedButtonRows(
      payload.embedButtons ??
        payload.roleButtons,
      action.guildId
    );

  const hasEmbedContent =
    Boolean(
      title ||
      description ||
      footer ||
      payload.author ||
      fields.length > 0 ||
      payload.image ||
      payload.thumbnail
    );

  if (
    !hasEmbedContent &&
    contentParts.length === 0
  ) {
    throw new Error(
      "El mensaje no contiene contenido publicable."
    );
  }

  const messageOptions = {
    content:
      contentParts.length > 0
        ? contentParts.join("\n")
        : undefined,
    embeds: hasEmbedContent ? [embed] : [],
    files,
    components,
    allowedMentions: {
      parse: [
        ...(mentionEveryone || mentionHere
          ? ["everyone" as const]
          : [])
      ],
      roles: roleMentionIds,
      users: userMentionIds,
      repliedUser: false
    }
  };

  let message: any;

  if (deliveryMode === "user") {
    const buttonConfigs = payload.embedButtons ?? payload.roleButtons ?? [];
    const hasInteractiveButtons = buttonConfigs.some(
      (button) => button && button.type !== "link"
    );

    if (hasInteractiveButtons) {
      throw new Error(
        "Discord no permite botones interactivos de aplicación en un webhook normal. Para publicar como Usuario, usa reacciones o botones de enlace; para botones de rol/canal usa Servidor."
      );
    }

    if (!permissions.has(PermissionFlagsBits.ManageWebhooks)) {
      throw new Error(
        "Para publicar como Usuario, VEXEN necesita el permiso Gestionar webhooks en ese canal."
      );
    }

    const webhooks = await sendChannel.fetchWebhooks();
    let publisherWebhook = webhooks.find(
      (item) => item.owner?.id === client.user?.id && item.name === "VEXEN CONTROL STAFF"
    );

    if (!publisherWebhook) {
      publisherWebhook = await sendChannel.createWebhook({
        name: "VEXEN CONTROL STAFF",
        reason: "Publicaciones de VEXEN Control con identidad visual del Staff"
      });
    }

    message = await publisherWebhook.send({
      ...messageOptions,
      username: deliveryName ?? "VEXEN Staff",
      avatarURL: deliveryAvatar,
      withComponents: components.length > 0
    } as any);
  } else {
    message = await sendChannel.send(messageOptions);
  }

  const reactions =
    Array.isArray(
      payload.reactions
    )
      ? payload.reactions
      : [];

  for (
    const reaction of reactions
  ) {
    if (
      typeof reaction !==
        "string" ||
      !reaction.trim()
    ) {
      continue;
    }

    try {
      await message.react(
        reaction.trim()
      );
    } catch (error) {
      console.warn(
        `[VEXEN] No se pudo añadir la reacción ${reaction}:`,
        error
      );
    }
  }

  console.log(
    `[VEXEN] Embed ${action.id} publicado en #${sendChannel.name} (${message.id}).`
  );

  return message.id;
}

async function processPendingActions(client: Client, options: WorkerOptions, guildId: string): Promise<boolean> {
  if (!client.isReady()) return false;
  const url = new URL("/api/bot/embed-actions/pending",options.apiBaseUrl);
  url.searchParams.set("guildId",guildId);
  url.searchParams.set("limit","1");
  const response = await fetch(url,{headers:apiHeaders(options.heartbeatSecret),signal:AbortSignal.timeout(20_000)});
  // The API owns licensing; an inactive guild must not stall other queues.
  if(response.status===403)return false;
  if(!response.ok)throw new Error(`La API rechazó la consulta de embeds: ${response.status}`);
  const actions=(await response.json() as PendingActionsResponse).data??[];
  for(const action of actions){
    if(action.guildId!==guildId)throw new Error("EMBED_GUILD_SCOPE_MISMATCH");
    if(!(await markProcessing(options.apiBaseUrl,options.heartbeatSecret,action.id)))continue;
    let messageId:string;
    try{messageId=await executeEmbedAction(client,action);}
    catch(error){await markFailed(options.apiBaseUrl,options.heartbeatSecret,action.id,error);continue;}
    // Publication succeeded. A transport failure must never turn it into a resend.
    for(let attempt=0;attempt<3;attempt++){
      try{await markCompleted(options.apiBaseUrl,options.heartbeatSecret,action.id,messageId);break;}
      catch(error){if(attempt===2)console.error(`[VEXEN] Publicación ${action.id} enviada, confirmación pendiente:`,error);}
    }
  }
  return actions.length>0;
}

async function resolveMember(
  interactionMember:
    GuildMember | unknown,
  guildId: string,
  userId: string,
  client: Client
): Promise<GuildMember> {
  if (
    interactionMember &&
    typeof interactionMember ===
      "object" &&
    "roles" in interactionMember &&
    "user" in interactionMember
  ) {
    return interactionMember as GuildMember;
  }

  const guild =
    client.guilds.cache.get(
      guildId
    ) ??
    await client.guilds.fetch(
      guildId
    );

  return guild.members.fetch(
    userId
  );
}

function registerRoleButtonHandler(
  client: Client
): void {
  client.on(
    Events.InteractionCreate,
    async (interaction) => {
      if (
        !interaction.isButton() ||
        !interaction.customId.startsWith(
          ROLE_BUTTON_PREFIX
        ) ||
        !interaction.guildId
      ) {
        return;
      }

      const roleId =
        interaction.customId.slice(
          ROLE_BUTTON_PREFIX.length
        );

      if (
        !/^\d{16,20}$/.test(
          roleId
        )
      ) {
        await interaction.reply({
          content:
            "Este botón de rol ya no es válido.",
          ephemeral: true
        });

        return;
      }

      try {
        const guild =
          interaction.guild ??
          await client.guilds.fetch(
            interaction.guildId
          );

        const role =
          guild.roles.cache.get(
            roleId
          ) ??
          await guild.roles.fetch(
            roleId
          );

        if (!role) {
          throw new Error(
            "El rol ya no existe."
          );
        }

        if (
          role.id === guild.id
        ) {
          throw new Error(
            "No se puede asignar @everyone."
          );
        }

        if (role.managed) {
          throw new Error(
            "Ese rol está administrado por Discord."
          );
        }

        if (
          role.name
            .toUpperCase()
            .startsWith(
              "INT-"
            )
        ) {
          throw new Error(
            "Los roles internos de incorporación no pueden gestionarse desde este botón."
          );
        }

        const botMember =
          guild.members.me ??
          await guild.members.fetchMe();

        if (
          !botMember.permissions.has(
            PermissionFlagsBits.ManageRoles
          )
        ) {
          throw new Error(
            "VEXEN no tiene el permiso Gestionar roles."
          );
        }

        if (
          botMember.roles.highest.position <=
          role.position
        ) {
          throw new Error(
            "Ese rol está al mismo nivel o por encima de VEXEN."
          );
        }

        const member =
          await resolveMember(
            interaction.member,
            guild.id,
            interaction.user.id,
            client
          );

        if (
          member.roles.cache.has(
            role.id
          )
        ) {
          await member.roles.remove(
            role,
            "Botón de rol de VEXEN Control"
          );

          await interaction.reply({
            content:
              `Se retiró el rol **${role.name}**.`,
            ephemeral: true
          });

          return;
        }

        await member.roles.add(
          role,
          "Botón de rol de VEXEN Control"
        );

        await interaction.reply({
          content:
            `Se añadió el rol **${role.name}**.`,
          ephemeral: true
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "No se pudo modificar el rol.";

        if (
          interaction.replied ||
          interaction.deferred
        ) {
          await interaction.followUp({
            content: message,
            ephemeral: true
          });

          return;
        }

        await interaction.reply({
          content: message,
          ephemeral: true
        });
      }
    }
  );
}

export function startEmbedActionWorker(
  client: Client,
  options: WorkerOptions
): () => void {
  const intervalMs =
    options.intervalMs ??
    3_000;

  let stopped = false;
  let guildCursor = 0;
  let running = false;
  let consecutiveFailures = 0;
  let nextAttemptAt = 0;

  registerRoleButtonHandler(
    client
  );

  const run =
    async (): Promise<void> => {
      if (stopped || running || Date.now() < nextAttemptAt) {
        return;
      }

      running = true;

      try {
        let more=true;
        while(more && !stopped && client.isReady()) {
          more=false;
          const guilds=[...client.guilds.cache.keys()];
          if(!guilds.length)break;
          const offset=guildCursor++ % guilds.length;
          let cycleError:unknown=null;
          for(let i=0;i<guilds.length&&!stopped;i++) {
            try { more=(await processPendingActions(client,options,guilds[(offset+i)%guilds.length]!))||more; }
            catch(error){cycleError=error;}
          }
          if(cycleError)throw cycleError;
          await new Promise<void>(resolve=>setImmediate(resolve));
        }
        consecutiveFailures = 0;
        nextAttemptAt = 0;
      } catch (error) {
        consecutiveFailures += 1;
        const retryMs = Math.min(
          30_000,
          intervalMs * 2 ** Math.min(consecutiveFailures, 4)
        );
        nextAttemptAt = Date.now() + retryMs;
        console.warn(
          `[VEXEN] No se pudieron consultar las publicaciones pendientes. Reintento en ${retryMs} ms:`,
          error
        );
      } finally {
        running = false;
      }
    };

  void run();

  const timer =
    setInterval(
      () => {
        void run();
      },
      intervalMs
    );

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}







