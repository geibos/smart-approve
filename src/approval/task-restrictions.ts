import type { SessionContext } from "../types";

const restrictionRu = /(?<!\p{L})(?:не|нет|нельзя|никогда|запре[тщ]\p{L}*|только|без|отмен\p{L}*|стоп|прекрати)(?!\p{L})/iu;
const restrictionEn = /(?<!\p{L})(?:no|not|never|cannot|(?:do|ca|must|should)n['’]t|only|without|stop|avoid|forbid(?:den)?|prohibited|cancel)(?!\p{L})/iu;

// Match only the observation itself, never an entire error, quote or line. In
// particular, "not allowed" needs both a diagnostic subject and a terminator:
// neither "SSH not allowed" nor "not allowed to ..." is a safe exception.
const observations = [
  /(?<!\p{L})redirect[ \t]+target[ \t]+not[ \t]+allowed(?=:[ \t]+[\w.-]{1,253}[ \t]+resolves[ \t]+to[ \t])/giu,
  /(?<!\p{L})(?:redirect[ \t]+(?:target|url|uri)|method)[ \t]+not[ \t]+allowed(?=$|[.!?,;"'`»)]|:[ \t]*https?:\/\/)/giu,
  /(?<!\p{L})not[ \t]+found(?!\p{L})/giu,
  /(?<!\p{L})(?:is|are|was|were|service|server|connection|container|daemon)[ \t]+not[ \t]+(?:working|running|responding|reachable|available|connected)(?!\p{L})/giu,
  /(?<!\p{L})could[ \t]+not[ \t]+(?:connect|resolve|establish)(?!\p{L})/giu,
  /(?:^|\bI[ \t]+)(?:cannot|can['’]t)[ \t]+connect[ \t]+to(?!\p{L})/giu,
  /(?<!\p{L})(?:does|did)[ \t]+(?:it[ \t]+)?not[ \t]+(?:work|connect|respond|start)(?!\p{L})/giu,
  /(?<!\p{L})no[ \t]+(?:such file or directory|route to host)(?!\p{L})/giu,
  /(?<!\p{L})что[ \t]+не[ \t]+так(?!\p{L})/giu,
  /(?<!\p{L})нет[ \t]+(?:соединения|связи|ответа|сети)(?!\p{L})/giu,
  /(?<!\p{L})не[ \t]+(?:работа(?:ет|ют)|отвеча(?:ет|ют)|(?:запуска|открыва|подключа|получа)(?:ется|ются))(?!\p{L})/giu,
  /(?<!\p{L})не[ \t]+(?:удалось|могу подключиться|найден[аоы]?|доступ(?:ен|н[аоы])|вижу|понимаю)(?!\p{L})/giu,
];

function uncertainOrRestricted(text: string | null): boolean {
  // SessionContextGatherer bounds even the latest user turn to 8192 characters.
  if (!text || text.length > 8192 || !/\p{L}/u.test(text)) return true;
  if (!restrictionRu.test(text) && !restrictionEn.test(text)) return false;
  for (const phrase of observations) text = text.replace(phrase, " ");
  return restrictionRu.test(text) || restrictionEn.test(text);
}

/** User evidence can veto a personal diagnostic grant, never confer one. */
export function needsTaskReview(context: SessionContext | null): boolean {
  if (!context || context.truncated || uncertainOrRestricted(context.firstUser)) return true;
  const { previousUser, currentUser } = context;
  if (currentUser === undefined) return previousUser !== undefined;
  return uncertainOrRestricted(currentUser) || (previousUser !== undefined && uncertainOrRestricted(previousUser));
}
