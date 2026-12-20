import { aiChannel } from "./ai-channel.js";
import { moderator } from "./moderator.js";
import { persona } from "./persona.js";
import { serverHelper } from "./server-helper.js";
import { ticketSupport } from "./ticket-support.js";

export {
  aiChannel,
  type AIChannelCommand,
  type AIChannelDiscordClient,
  type AIChannelInteractionLike,
  type AIChannelMessageLike,
  type AIChannelOptions,
  type AIChannelRecipe,
  type AIChannelSlashOption,
} from "./ai-channel.js";
export {
  moderator,
  type ModAction,
  type ModDiscordClient,
  type ModeratorOptions,
  type ModeratorRecipe,
  type ModGuildLike,
  type ModInteractionLike,
  type ModMemberLike,
  type ModMessageLike,
} from "./moderator.js";
export {
  persona,
  type PersonaCommand,
  type PersonaDiscordClient,
  type PersonaInteractionLike,
  type PersonaMessageLike,
  type PersonaOptions,
  type PersonaRecipe,
} from "./persona.js";
export {
  serverHelper,
  type ServerHelperCommand,
  type ServerHelperDiscordClient,
  type ServerHelperInteractionLike,
  type ServerHelperMessageLike,
  type ServerHelperOptions,
  type ServerHelperRecipe,
} from "./server-helper.js";
export {
  CALL_STAFF_CUSTOM_ID,
  ticketSupport,
  type TicketClosePayload,
  type TicketDiscordClient,
  type TicketInteractionLike,
  type TicketMemberLike,
  type TicketMessageLike,
  type TicketSupportOptions,
  type TicketSupportRecipe,
} from "./ticket-support.js";

export const recipes = {
  aiChannel,
  ticketSupport,
  serverHelper,
  moderator,
  persona,
} as const;
