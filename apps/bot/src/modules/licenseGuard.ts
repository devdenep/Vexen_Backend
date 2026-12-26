import { ActionRowBuilder,ButtonBuilder,ButtonStyle,type ChatInputCommandInteraction } from "discord.js";
import { getGuildLicenseState } from "@vexmod/database";
export const PUBLIC_COMMANDS=new Set(["help","info","status"]);
export async function requireActiveLicense(interaction:ChatInputCommandInteraction):Promise<boolean>{
 if(!interaction.guildId)return false; if(PUBLIC_COMMANDS.has(interaction.commandName))return true;
 const state=await getGuildLicenseState(interaction.guildId); if(state.active)return true;
 const url=process.env.VEXEN_PURCHASE_URL?.trim()||process.env.VEXEN_CONTROL_URL?.trim()||"https://vexen.info";
 const button=new ButtonBuilder().setLabel("Obtener licencia").setStyle(ButtonStyle.Link).setURL(url);
 if(!interaction.replied&&!interaction.deferred) await interaction.reply({content:"Este servidor no dispone de una licencia activa de VEXEN.",components:[new ActionRowBuilder<ButtonBuilder>().addComponents(button)],ephemeral:true});
 return false;
}
