import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type {
  ExternalDataStatus,
  NormalizedLeaderboardEntry,
  NormalizedLeaderboardResponse,
  NormalizedMatchDetail,
  NormalizedMatchPlayer,
  NormalizedPlayerHeroStat,
  NormalizedPlayerMatch,
  NormalizedPlayerSummary,
  PatchNoteTranslationResponse,
  PlayerbaseOverviewResponse,
  RankDistributionResponse,
  RankDistributionTier,
} from './external-data.types';

import {
  ALLOWED_REGIONS,
  DEADLOCK_API_BASE,
  DEFAULT_LEADERBOARD_REGION,
  EXTERNAL_CACHE_TTL_SECONDS,
  GEMINI_TRANSLATION_CONFIG,
  LEADERBOARD_LIMIT_CONFIG,
  MAX_RANK_TIER,
  OPENAI_TRANSLATION_CONFIG,
  RANK_POINTS_PER_TIER,
  REGIONAL_LIST,
  STEAM64_BASE,
  STEAM_NEWS_URL,
} from './external-data.config';

interface SteamNewsItemRaw {
  gid?: string;
  title?: string;
  contents?: string;
}

interface SteamNewsApiResponse {
  appnews?: {
    newsitems?: SteamNewsItemRaw[];
  };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
}

type PatchLineImpact = 'buff' | 'nerf' | 'adj' | 'fix';

interface PatchBatchTranslationResult {
  translations: Record<string, string>;
  impacts: Record<string, PatchLineImpact>;
}

const PATCH_TRANSLATION_SYSTEM_PROMPT =
  'Você é um tradutor e analista especializado em notas de atualização (patch notes) do jogo Deadlock (Valve) para português brasileiro (PT-BR) natural, claro e sem erros gramaticais.\n' +
  'Regras obrigatórias:\n' +
  '1. Em "items", traduza TODAS as entradas recebidas do inglês para português brasileiro (PT-BR), incluindo títulos de atualização (ex.: "Minor Update - 11-26-2026" -> "Atualização Menor - 26/11/2026"), cabeçalhos de seção (ex.: "General" -> "Geral", "Items" -> "Itens", "Heroes" -> "Heróis", "Bug Fixes" -> "Correções de Bugs"), frases introdutórias/narrativas e todas as notas. NUNCA copie a frase em inglês sem traduzir em "items".\n' +
  '2. Preserve TODOS os números, porcentagens, durações, unidades (m, s, %), sinais (+/-) e setas (->) com exatidão.\n' +
  '3. Mantenha sem traduzir os nomes próprios dos heróis (ex.: Abrams, Apollo, Baba, Bebop, Calico, Celeste, Doorman, Dynamo, Grey Talon, Haze, Holliday, Infernus, Ivy, Kelvin, Lady Geist, Lash, McGinnis, Mirage, Mo & Krill, Nurse Harrow, Paradox, Pocket, Rem, Seven, Shiv, Sinclair, Venator, Vindicta, Viscous, Vyper, Warden, Wraith, Yamato) e siglas como T1, T2, T3.\n' +
  '4. Se uma linha começar com "Nome: ...", preserve a estrutura "Nome: ..." no início da frase.\n' +
  '5. Use terminologia consistente do Deadlock em PT-BR: Souls -> Almas; Boons -> Bênçãos; Net Worth -> Patrimônio; Soul Orb -> Orbe de Alma; Bullet Damage -> Dano de Arma; Spirit Damage/Power -> Dano Espiritual/Poder Espiritual; Bullet Resist -> Resistência a Balas; Spirit Resist -> Resistência Espiritual; Cooldown -> Tempo de Recarga; Parry -> Aparar; Heavy/Light Melee -> Corpo a Corpo Pesado/Leve; Unstable Rift -> Fenda Instável; Sinner\'s Sacrifice -> Sacrifício do Pecador; Trooper(s) -> Troopers.\n' +
  '6. Classifique cada linha de mudança de herói, habilidade ou item em "impacts" com exatamente um valor: "buff" (melhoria de poder, maior dano/vida/alcance/escala/duração benéfica, menor cooldown/custo), "nerf" (redução de poder, menor dano/vida/alcance/duração, maior cooldown/custo/dano próprio), "fix" (correção de bug, ex.: "Fixed...") ou "adj" (ajuste neutro/misto, rework de mecânica, melhoria apenas de tooltip/UI, troca entre tiers). Omita de "impacts" títulos, cabeçalhos de seção e textos narrativos.\n' +
  '7. Responda APENAS com um objeto JSON no formato {"items": {"0": "...", ...}, "impacts": {"0": "buff|nerf|adj|fix", ...}} mantendo exatamente as mesmas chaves numéricas enviadas em "items". NUNCA junte, mescle ou desloque textos de uma chave para outra: cada chave "N" deve conter exclusivamente a tradução da entrada "N".';

@Injectable()
export class ExternalDataService {
  private readonly logger = new Logger(ExternalDataService.name);
  private readonly refreshingKeys = new Set<string>();
  private readonly inflightTranslations = new Map<string, Promise<PatchNoteTranslationResponse>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private normalizeAccountId(raw: string): string {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) {
      throw new BadRequestException('Steam ID / Account ID inválido.');
    }
    const val = BigInt(clean);
    if (val > STEAM64_BASE) {
      return (val - STEAM64_BASE).toString();
    }
    return val.toString();
  }

  private async fetchJson<T>(url: string, timeoutMs = 10_000): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} em ${url}`);
      }
      return (await res.json()) as T;
    }
    throw new Error(`HTTP 429 em ${url}`);
  }

  private async withDbCache<T>(
    key: string,
    source: string,
    ttlSeconds: number,
    producer: () => Promise<T>,
    staleWhileRevalidate = false,
  ): Promise<{ data: T; fetchedAt: string }> {
    const now = new Date();
    const cached = await this.prisma.externalCache.findUnique({
      where: { key },
    });

    if (cached && cached.expiresAt > now) {
      return {
        data: cached.payload as T,
        fetchedAt: cached.fetchedAt.toISOString(),
      };
    }

    const refresh = async () => {
      const fresh = await producer();
      const fetchedAt = new Date();
      const expiresAt = new Date(fetchedAt.getTime() + ttlSeconds * 1000);

      await this.prisma.externalCache.upsert({
        where: { key },
        create: {
          key,
          source,
          payload: fresh as unknown as Prisma.InputJsonValue,
          fetchedAt,
          expiresAt,
        },
        update: {
          source,
          payload: fresh as unknown as Prisma.InputJsonValue,
          fetchedAt,
          expiresAt,
        },
      });

      return { data: fresh, fetchedAt: fetchedAt.toISOString() };
    };

    if (cached && staleWhileRevalidate) {
      if (!this.refreshingKeys.has(key)) {
        this.refreshingKeys.add(key);
        void refresh()
          .catch((err) => {
            this.logger.warn(
              `Falha ao revalidar cache em segundo plano (${key}): ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .finally(() => {
            this.refreshingKeys.delete(key);
          });
      }
      return {
        data: cached.payload as T,
        fetchedAt: cached.fetchedAt.toISOString(),
      };
    }

    try {
      return await refresh();
    } catch (err) {
      this.logger.warn(
        `Falha ao consultar fonte externa (${key}): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (cached) {
        return {
          data: cached.payload as T,
          fetchedAt: cached.fetchedAt.toISOString(),
        };
      }
      throw new ServiceUnavailableException(
        'Fonte externa temporariamente indisponível.',
      );
    }
  }

  async getPlayerSummary(rawAccountId: string): Promise<NormalizedPlayerSummary> {
    const accountId = this.normalizeAccountId(rawAccountId);
    const cacheKey = `player_summary:${accountId}`;

    const { data, fetchedAt } = await this.withDbCache<Omit<NormalizedPlayerSummary, 'fetchedAt'>>(
      cacheKey,
      'deadlock-api',
      EXTERNAL_CACHE_TTL_SECONDS.playerSummary,
      async () => {
        const [heroRes, historyRes, mmrRes, rankRes, steamRes] = await Promise.allSettled([
          this.fetchJson<Array<Record<string, unknown>>>(
            `${DEADLOCK_API_BASE}/v1/players/${accountId}/hero-stats`,
          ),
          this.fetchJson<Array<Record<string, unknown>>>(
            `${DEADLOCK_API_BASE}/v1/players/${accountId}/match-history`,
          ),
          this.fetchJson<Array<Record<string, unknown>>>(
            `${DEADLOCK_API_BASE}/v1/players/${accountId}/mmr`,
          ),
          this.fetchJson<{ badge?: number | null; rank?: number | null; subrank?: number | null }>(
            `${DEADLOCK_API_BASE}/v1/players/${accountId}/rank`,
          ),
          this.fetchJson<Array<Record<string, unknown>>>(
            `${DEADLOCK_API_BASE}/v1/players/steam?account_ids=${accountId}`,
          ),
        ]);

        const rawHeroes = heroRes.status === 'fulfilled' && Array.isArray(heroRes.value) ? heroRes.value : [];
        const rawHistory = historyRes.status === 'fulfilled' && Array.isArray(historyRes.value) ? historyRes.value : [];
        const rawMmr = mmrRes.status === 'fulfilled' && Array.isArray(mmrRes.value) ? mmrRes.value : [];
        const rawRank = rankRes.status === 'fulfilled' ? rankRes.value : null;
        const rawSteam = steamRes.status === 'fulfilled' && Array.isArray(steamRes.value) ? steamRes.value[0] : null;

        const topHeroes: NormalizedPlayerHeroStat[] = rawHeroes
          .map((h) => {
            const matches = Number(h.matches_played ?? h.matches ?? 0);
            const wins = Number(h.wins ?? 0);
            const kills = Number(h.kills ?? 0);
            const deaths = Number(h.deaths ?? 0);
            const assists = Number(h.assists ?? 0);
            return {
              heroId: Number(h.hero_id ?? 0),
              matches,
              wins,
              winRate: matches > 0 ? Number(((wins / matches) * 100).toFixed(2)) : 0,
              kills,
              deaths,
              assists,
              kda: Number(((kills + assists) / Math.max(1, deaths)).toFixed(2)),
              soulsPerMin: Number(Number(h.networth_per_min ?? 0).toFixed(1)),
              damagePerMin: Number(Number(h.damage_per_min ?? 0).toFixed(1)),
              accuracy: Number((Number(h.accuracy ?? 0) * 100).toFixed(1)),
              timePlayedSec: Number(h.time_played ?? 0),
            };
          })
          .filter((h) => h.heroId > 0 && h.matches > 0)
          .sort((a, b) => b.matches - a.matches);

        const totalMatches = topHeroes.reduce((acc, h) => acc + h.matches, 0);
        const totalWins = topHeroes.reduce((acc, h) => acc + h.wins, 0);
        const totalKills = topHeroes.reduce((acc, h) => acc + h.kills, 0);
        const totalDeaths = topHeroes.reduce((acc, h) => acc + h.deaths, 0);
        const totalAssists = topHeroes.reduce((acc, h) => acc + h.assists, 0);

        const weightedSpm =
          totalMatches > 0
            ? topHeroes.reduce((acc, h) => acc + h.soulsPerMin * h.matches, 0) / totalMatches
            : 0;
        const weightedDpm =
          totalMatches > 0
            ? topHeroes.reduce((acc, h) => acc + h.damagePerMin * h.matches, 0) / totalMatches
            : 0;

        const recentMatches: NormalizedPlayerMatch[] = rawHistory
          .slice(0, 20)
          .map((m) => {
            const team = Number(m.player_team ?? 0);
            const result = Number(m.match_result ?? -1);
            return {
              matchId: Number(m.match_id ?? 0),
              heroId: Number(m.hero_id ?? 0),
              durationSec: Number(m.match_duration_s ?? 0),
              won: result === team,
              kills: Number(m.player_kills ?? 0),
              deaths: Number(m.player_deaths ?? 0),
              assists: Number(m.player_assists ?? 0),
              netWorth: Number(m.net_worth ?? 0),
              startTime: Number(m.start_time ?? 0),
            };
          })
          .filter((m) => m.matchId > 0);

        const latestMmr = rawMmr[0];
        const rankBadge =
          typeof rawRank?.badge === 'number' && rawRank.badge > 0
            ? rawRank.badge
            : typeof rawRank?.rank === 'number' && rawRank.rank > 0
              ? rawRank.rank * 10 + (typeof rawRank.subrank === 'number' && rawRank.subrank > 0 ? rawRank.subrank : 1)
              : typeof latestMmr?.division === 'number' && typeof latestMmr?.division_tier === 'number'
                ? latestMmr.division * 10 + latestMmr.division_tier
                : null;

        return {
          accountId,
          personaName: typeof rawSteam?.personaname === 'string' ? rawSteam.personaname : null,
          avatarUrl: typeof rawSteam?.avatarfull === 'string'
            ? rawSteam.avatarfull
            : typeof rawSteam?.avatar === 'string'
              ? rawSteam.avatar
              : null,
          rankBadge,
          matches: totalMatches,
          wins: totalWins,
          winRate: totalMatches > 0 ? Number(((totalWins / totalMatches) * 100).toFixed(2)) : 0,
          kda: Number(((totalKills + totalAssists) / Math.max(1, totalDeaths)).toFixed(2)),
          soulsPerMin: Number(weightedSpm.toFixed(1)),
          damagePerMin: Number(weightedDpm.toFixed(1)),
          topHeroes: topHeroes.slice(0, 12),
          recentMatches,
        };
      },
    );

    return { ...data, fetchedAt };
  }

  private async getActiveMatchesMap(): Promise<
    Record<string, { matchId: number; heroId: number; startTime: number }>
  > {
    try {
      const { data } = await this.withDbCache<
        Record<string, { matchId: number; heroId: number; startTime: number }>
      >(
        'active_matches_map',
        'deadlock-api',
        EXTERNAL_CACHE_TTL_SECONDS.activeMatches,
        async () => {
        const list = await this.fetchJson<
          Array<{
            match_id?: number;
            start_time?: number;
            players?: Array<{ account_id?: number; hero_id?: number }>;
          }>
        >(`${DEADLOCK_API_BASE}/v1/matches/active`);

        const map: Record<string, { matchId: number; heroId: number; startTime: number }> = {};
        if (!Array.isArray(list)) return map;

        for (const match of list) {
          const matchId = Number(match.match_id ?? 0);
          const startTime = Number(match.start_time ?? 0);
          if (!matchId || !Array.isArray(match.players)) continue;
          for (const p of match.players) {
            const aid = Number(p.account_id ?? 0);
            const hid = Number(p.hero_id ?? 0);
            if (aid > 0 && hid > 0) {
              map[String(aid)] = { matchId, heroId: hid, startTime };
            }
          }
        }
        return map;
      });
      return data;
    } catch {
      return {};
    }
  }

  private async loadSnapshotPage(
    requestedPage: number,
    limit: number,
    tier: number | null,
    region: string,
    heroIds: number[] = [],
  ): Promise<{
    total: number;
    page: number;
    rows: Array<{ rank: number; accountId: number; points: number; topHeroes: number[] }>;
  } | null> {
    try {
      if (heroIds.length > 0) {
        const synced = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM leaderboard_snapshot WHERE cardinality(top_heroes) > 0) AS ok`;
        if (!synced[0]?.ok) return null;
      } else {
        const hasAny = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM leaderboard_snapshot) AS ok`;
        if (!hasAny[0]?.ok) return null;
      }

      const lo = tier ? RANK_POINTS_PER_TIER * (tier - 1) : -1000000;
      const hi = tier && tier < MAX_RANK_TIER ? RANK_POINTS_PER_TIER * tier : 1000000000;
      const regionSql =
        region === 'Global' ? Prisma.empty : Prisma.sql`AND region = ${region}`;
      const heroSql =
        heroIds.length === 1
          ? Prisma.sql`AND top_heroes[1] = ${heroIds[0]}`
          : heroIds.length === 2
            ? Prisma.sql`AND top_heroes[1:4] @> ${heroIds}::int[]`
            : heroIds.length >= 3
              ? Prisma.sql`AND top_heroes @> ${heroIds}::int[]`
              : Prisma.empty;

      const countRows = await this.prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total
        FROM leaderboard_snapshot
        WHERE points >= ${lo} AND points < ${hi} ${regionSql} ${heroSql}`;
      const total = Number(countRows[0]?.total ?? 0);

      const above = tier
        ? Number(
            (
              await this.prisma.$queryRaw<Array<{ above: bigint }>>`
                SELECT COUNT(*)::bigint AS above
                FROM leaderboard_snapshot
                WHERE points >= ${hi} ${regionSql} ${heroSql}`
            )[0]?.above ?? 0,
          )
        : 0;

      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * limit;

      const rows = await this.prisma.$queryRaw<
        Array<{ account_id: bigint; points: number; top_heroes: number[] }>
      >`
        SELECT account_id, points, top_heroes
        FROM leaderboard_snapshot
        WHERE points >= ${lo} AND points < ${hi} ${regionSql} ${heroSql}
        ORDER BY points DESC, account_id ASC
        LIMIT ${limit} OFFSET ${offset}`;

      return {
        total,
        page,
        rows: rows.map((r, idx) => ({
          rank: above + offset + idx + 1,
          accountId: Number(r.account_id),
          points: Number(r.points),
          topHeroes: Array.isArray(r.top_heroes) ? r.top_heroes : [],
        })),
      };
    } catch (err) {
      this.logger.warn(
        `Snapshot do leaderboard indisponível: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private async searchSnapshotByNick(
    query: string,
    requestedPage: number,
    limit: number,
    tier: number | null,
    region: string,
    heroIds: number[] = [],
  ): Promise<{
    total: number;
    page: number;
    rows: Array<{ rank: number; accountId: number; points: number; topHeroes: number[] }>;
  } | null> {
    try {
      if (heroIds.length > 0) {
        const synced = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM leaderboard_snapshot WHERE cardinality(top_heroes) > 0) AS ok`;
        if (!synced[0]?.ok) return null;
      } else {
        const hasAny = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM leaderboard_snapshot) AS ok`;
        if (!hasAny[0]?.ok) return null;
      }

      const STEAM64_BASE = 76561197960265728n;
      const toAccountId = (raw?: string | null): number | null => {
        if (!raw) return null;
        const clean = raw.trim();
        if (!/^\d+$/.test(clean)) return null;
        if (clean.length === 17 && clean.startsWith('7656119')) {
          const aid = Number(BigInt(clean) - STEAM64_BASE);
          return Number.isInteger(aid) && aid > 0 ? aid : null;
        }
        if (clean.length >= 3 && clean.length <= 12) {
          const aid = Number(clean);
          return Number.isInteger(aid) && aid > 0 ? aid : null;
        }
        return null;
      };

      const resolveVanityAccountId = async (vanity: string): Promise<number | null> => {
        try {
          const res = await fetch(
            `https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?xml=1`,
            { signal: AbortSignal.timeout(4000) },
          );
          if (!res.ok) return null;
          const xml = await res.text();
          const m = xml.match(/<steamID64>(\d{17})<\/steamID64>/);
          return m ? toAccountId(m[1]) : null;
        } catch {
          return null;
        }
      };

      const directIds: number[] = [];
      let steamRows: Array<{ account_id?: number }> = [];

      const q = query.trim();
      const profileMatch = q.match(/steamcommunity\.com\/profiles\/(\d{17})/i);
      const idUrlMatch = q.match(/steamcommunity\.com\/id\/([a-zA-Z0-9_-]+)/i);
      const shortSteamMatch = q.match(/s\.team\/p\/[a-z0-9-]+/i);

      if (q.startsWith('@')) {
        const handleClean = q.slice(1).trim();
        if (handleClean.length >= 2) {
          const prof = await this.prisma.profile.findFirst({
            where: { handle: { equals: handleClean, mode: 'insensitive' } },
            select: { steamId: true, user: { select: { steamId: true } } },
          });
          const aid = toAccountId(prof?.steamId ?? prof?.user?.steamId ?? null);
          if (aid) directIds.push(aid);
        }
      } else if (profileMatch) {
        const aid = toAccountId(profileMatch[1]);
        if (aid) directIds.push(aid);
      } else if (idUrlMatch) {
        const aid = await resolveVanityAccountId(idUrlMatch[1]);
        if (aid) directIds.push(aid);
      } else if (shortSteamMatch) {
        try {
          const fullUrl = q.startsWith('http') ? q : `https://${q}`;
          const res = await fetch(fullUrl, { redirect: 'follow', signal: AbortSignal.timeout(4000) });
          const m = res.url.match(/\/profiles\/(\d{17})/);
          const v = res.url.match(/\/id\/([a-zA-Z0-9_-]+)/);
          const aid = m ? toAccountId(m[1]) : v ? await resolveVanityAccountId(v[1]) : null;
          if (aid) directIds.push(aid);
        } catch {
          // Ignora falha na resolução de link curto
        }
      } else {
        const numId = toAccountId(q);
        if (numId) {
          directIds.push(numId);
        } else {
          const [searchRes, vanityRes] = await Promise.allSettled([
            this.fetchJson<Array<{ account_id?: number }>>(
              `${DEADLOCK_API_BASE}/v1/players/steam-search?search_query=${encodeURIComponent(q)}&limit=50`,
              10_000,
            ),
            /^[a-zA-Z0-9_-]{2,64}$/.test(q) ? resolveVanityAccountId(q) : Promise.resolve(null),
          ]);
          if (searchRes.status === 'fulfilled' && Array.isArray(searchRes.value)) {
            steamRows = searchRes.value;
          }
          if (vanityRes.status === 'fulfilled' && vanityRes.value) {
            directIds.push(vanityRes.value);
          }
        }
      }

      const candidateIds = Array.from(
        new Set([
          ...directIds,
          ...steamRows
            .map((r) => Number(r.account_id ?? 0))
            .filter((id) => Number.isInteger(id) && id > 0),
        ]),
      );
      if (candidateIds.length === 0) {
        return { total: 0, page: 1, rows: [] };
      }

      const lo = tier ? RANK_POINTS_PER_TIER * (tier - 1) : -1000000;
      const hi = tier && tier < MAX_RANK_TIER ? RANK_POINTS_PER_TIER * tier : 1000000000;
      const regionSql =
        region === 'Global' ? Prisma.empty : Prisma.sql`AND region = ${region}`;
      const heroSql =
        heroIds.length === 1
          ? Prisma.sql`AND top_heroes[1] = ${heroIds[0]}`
          : heroIds.length === 2
            ? Prisma.sql`AND top_heroes[1:4] @> ${heroIds}::int[]`
            : heroIds.length >= 3
              ? Prisma.sql`AND top_heroes @> ${heroIds}::int[]`
              : Prisma.empty;

      const matched = await this.prisma.$queryRaw<
        Array<{ account_id: bigint; points: number; top_heroes: number[] }>
      >`
        SELECT account_id, points, top_heroes
        FROM leaderboard_snapshot
        WHERE account_id = ANY(${candidateIds.map((id) => BigInt(id))}::bigint[])
          AND points >= ${lo} AND points < ${hi} ${regionSql} ${heroSql}
        ORDER BY points DESC, account_id ASC`;

      const total = matched.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * limit;
      const slice = matched.slice(offset, offset + limit);

      const ranked = await Promise.all(
        slice.map(async (r) => {
          const rkRows = await this.prisma.$queryRaw<Array<{ rk: bigint }>>`
            SELECT COUNT(*)::bigint + 1 AS rk
            FROM leaderboard_snapshot
            WHERE (points > ${r.points} OR (points = ${r.points} AND account_id < ${r.account_id}))
              ${regionSql} ${heroSql}`;
          return {
            rank: Number(rkRows[0]?.rk ?? 1),
            accountId: Number(r.account_id),
            points: Number(r.points),
            topHeroes: Array.isArray(r.top_heroes) ? r.top_heroes : [],
          };
        }),
      );

      return { total, page, rows: ranked };
    } catch (err) {
      this.logger.warn(
        `Busca global por nick indisponível: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async getLeaderboard(
    rawRegion: string,
    heroIds?: number[] | number,
    rawPage = 1,
    rawLimit: number = LEADERBOARD_LIMIT_CONFIG.defaultLimit,
    rawTier?: number,
    rawSearch?: string,
  ): Promise<NormalizedLeaderboardResponse> {
    const region = ALLOWED_REGIONS.has(rawRegion) ? rawRegion : DEFAULT_LEADERBOARD_REGION;
    const rawHeroList = Array.isArray(heroIds)
      ? heroIds
      : typeof heroIds === 'number'
        ? [heroIds]
        : [];
    const validHeroIds = Array.from(
      new Set(rawHeroList.filter((id) => Number.isInteger(id) && id > 0)),
    ).slice(0, LEADERBOARD_LIMIT_CONFIG.maxHeroFilterCount);
    const validHeroId = validHeroIds[0] ?? null;
    const heroKey =
      validHeroIds.length > 0 ? [...validHeroIds].sort((a, b) => a - b).join(',') : '0';
    const limit = Number.isFinite(rawLimit)
      ? Math.max(
          LEADERBOARD_LIMIT_CONFIG.minLimit,
          Math.min(LEADERBOARD_LIMIT_CONFIG.maxLimit, Math.floor(rawLimit)),
        )
      : LEADERBOARD_LIMIT_CONFIG.defaultLimit;
    const requestedPage = Number.isFinite(rawPage)
      ? Math.max(1, Math.min(LEADERBOARD_LIMIT_CONFIG.maxPageLimit, Math.floor(rawPage)))
      : 1;
    const validTier =
      typeof rawTier === 'number' &&
      Number.isInteger(rawTier) &&
      rawTier >= 1 &&
      rawTier <= MAX_RANK_TIER
        ? rawTier
        : null;
    const searchQuery =
      typeof rawSearch === 'string'
        ? rawSearch.trim().slice(0, LEADERBOARD_LIMIT_CONFIG.maxSearchChars)
        : '';

    const rawCacheKey =
      validHeroIds.length > 0
        ? `leaderboard_raw:v6:${region}:heroes:${heroKey}`
        : `leaderboard_raw:v5:${region}`;

    type BatchRankRow = {
      account_id?: number;
      badge?: number | null;
      rank?: number | null;
      subrank?: number | null;
      last_match?: {
        player_rank_final_flat_progress?: number | null;
      } | null;
    };

    type ResolvedRawEntry = {
      rank: number;
      accountId: number | null;
      accountName: string;
      badgeLevel: number | null;
      rankedRank: number | null;
      rankedSubrank: number | null;
      points: number | null;
      topHeroIds: number[];
    };

    const tierOfValues = (badgeLevel: number | null, rankedRank: number | null) => {
      if (typeof rankedRank === 'number' && rankedRank >= 1) return rankedRank;
      if (typeof badgeLevel === 'number' && badgeLevel >= 11) return Math.floor(badgeLevel / 10);
      return 0;
    };

    const fetchRanksBatch = async (ids: number[]): Promise<Map<number, BatchRankRow>> => {
      const unique = Array.from(new Set(ids.filter((id) => Number.isFinite(id) && id > 0)));
      const map = new Map<number, BatchRankRow>();
      const chunks: number[][] = [];
      for (let i = 0; i < unique.length; i += 100) {
        chunks.push(unique.slice(i, i + 100));
      }

      for (let w = 0; w < chunks.length; w += 3) {
        if (w > 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const wave = chunks.slice(w, w + 3);
        await Promise.allSettled(
          wave.map(async (chunk) => {
            const url = `${DEADLOCK_API_BASE}/v1/players/rank?account_ids=${chunk.join(',')}`;
            try {
              const rows = await this.fetchJson<BatchRankRow[]>(url, 15_000);
              if (Array.isArray(rows)) {
                for (const row of rows) {
                  if (typeof row.account_id === 'number' && row.account_id > 0) {
                    map.set(row.account_id, row);
                  }
                }
              }
            } catch {
              // Ignora falha pontual de lote de patente
            }
          }),
        );
      }
      return map;
    };

    const snapshot =
      searchQuery.length >= 2
        ? await this.searchSnapshotByNick(
            searchQuery,
            requestedPage,
            limit,
            validTier,
            region,
            validHeroIds,
          )
        : await this.loadSnapshotPage(
            requestedPage,
            limit,
            validTier,
            region,
            validHeroIds,
          );

    const { data: rawEntries } = snapshot
      ? { data: [] as ResolvedRawEntry[] }
      : await this.withDbCache<ResolvedRawEntry[]>(
      validHeroIds.length > 0
        ? `leaderboard_raw:v10:${region}:t${validTier ?? 0}:heroes:${heroKey}`
        : rawCacheKey,
      'deadlock-api',
      EXTERNAL_CACHE_TTL_SECONDS.leaderboardRaw,
      async () => {
        if (validHeroIds.length > 0) {
          const lo = validTier ? RANK_POINTS_PER_TIER * (validTier - 1) : -1000000;
          const hi =
            validTier && validTier < MAX_RANK_TIER
              ? RANK_POINTS_PER_TIER * validTier
              : 1000000000;
          const isGlobal = region === 'Global';

          let candidates: Array<{ account_id: bigint; points: number }> = [];
          try {
            const tierHaving = validTier
              ? ` AND pts >= ${lo} AND pts < ${hi}`
              : '';
            const sql =
              'SELECT account_id, argMax(player_rank_final_flat_progress, start_time) AS pts ' +
              'FROM match_player_latest ' +
              `WHERE start_time > now() - INTERVAL 14 DAY AND rank_interval = 2 AND hero_id IN (${validHeroIds.join(',')}) ` +
              'AND player_rank_final_flat_progress IS NOT NULL ' +
              'GROUP BY account_id ' +
              `HAVING COUNT(DISTINCT hero_id) = ${validHeroIds.length}${tierHaving} ` +
              'ORDER BY pts DESC LIMIT 3000';
            const sqlRes = await fetch(
              `${DEADLOCK_API_BASE}/v1/sql?format=json&query=${encodeURIComponent(sql)}`,
              { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(25_000) },
            );
            if (!sqlRes.ok) {
              this.logger.warn(`/v1/sql retornou HTTP ${sqlRes.status} para heroes=${heroKey}`);
            } else {
              const sqlRows = (await sqlRes.json()) as Array<{ account_id?: number; pts?: number }>;
              if (Array.isArray(sqlRows) && sqlRows.length > 0) {
                const sqlMapped = sqlRows
                  .map((r) => ({
                    account_id: BigInt(Math.floor(Number(r.account_id ?? 0))),
                    points: Math.round(Number(r.pts ?? 0)),
                  }))
                  .filter((r) => r.account_id > 0n);

                if (isGlobal) {
                  candidates = sqlMapped;
                } else if (sqlMapped.length > 0) {
                  const sqlIds = sqlMapped.map((r) => r.account_id);
                  const regRows = await this.prisma.$queryRaw<Array<{ account_id: bigint }>>`
                    SELECT account_id FROM leaderboard_snapshot
                    WHERE region = ${region} AND account_id = ANY(${sqlIds}::bigint[])`;
                  const allowed = new Set(regRows.map((r) => r.account_id.toString()));
                  candidates = sqlMapped.filter((r) => allowed.has(r.account_id.toString()));
                }
              }
            }
          } catch (err) {
            this.logger.warn(
              `Busca global por heróis via /v1/sql indisponível: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          if (candidates.length === 0) {
            candidates = isGlobal
              ? await this.prisma.$queryRaw<Array<{ account_id: bigint; points: number }>>`
                  SELECT account_id, points FROM leaderboard_snapshot
                  WHERE points >= ${lo} AND points < ${hi}
                  ORDER BY points DESC, account_id ASC
                  LIMIT 100`
              : await this.prisma.$queryRaw<Array<{ account_id: bigint; points: number }>>`
                  SELECT account_id, points FROM leaderboard_snapshot
                  WHERE region = ${region} AND points >= ${lo} AND points < ${hi}
                  ORDER BY points DESC, account_id ASC
                  LIMIT 100`;
          }

          candidates = candidates.slice(0, 100);

          if (candidates.length > 0) {
            const aboveRow = validTier
              ? isGlobal
                ? await this.prisma.$queryRaw<Array<{ above: bigint }>>`
                    SELECT COUNT(*)::bigint AS above FROM leaderboard_snapshot WHERE points >= ${hi}`
                : await this.prisma.$queryRaw<Array<{ above: bigint }>>`
                    SELECT COUNT(*)::bigint AS above FROM leaderboard_snapshot WHERE region = ${region} AND points >= ${hi}`
              : [{ above: BigInt(0) }];
            const above = Number(aboveRow[0]?.above ?? 0);

            const ids = candidates.map((c) => Number(c.account_id)).filter((id) => id > 0);
            const byAccount = new Map<number, Array<{ heroId: number; matches: number }>>();
            for (let i = 0; i < ids.length; i += 100) {
              if (i > 0) await new Promise((resolve) => setTimeout(resolve, 100));
              const chunk = ids.slice(i, i + 100);
              try {
                const stats = await this.fetchJson<Array<Record<string, unknown>>>(
                  `${DEADLOCK_API_BASE}/v1/players/hero-stats?account_ids=${chunk.join(',')}`,
                  25_000,
                );
                if (Array.isArray(stats)) {
                  for (const h of stats) {
                    const aid = Number(h.account_id ?? 0);
                    const hid = Number(h.hero_id ?? 0);
                    const m = Number(h.matches_played ?? h.matches ?? 0);
                    if (aid > 0 && hid > 0 && m > 0) {
                      const arr = byAccount.get(aid) ?? [];
                      arr.push({ heroId: hid, matches: m });
                      byAccount.set(aid, arr);
                    }
                  }
                }
              } catch (err) {
                this.logger.warn(
                  `Falha em hero-stats top5 batch: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }

            const matched: ResolvedRawEntry[] = [];
            for (let idx = 0; idx < candidates.length; idx += 1) {
              const aid = Number(candidates[idx].account_id);
              const played = byAccount.get(aid);
              if (!played || played.length === 0) continue;
              played.sort((a, b) => b.matches - a.matches);
              const topN =
                validHeroIds.length === 1 ? 1 : validHeroIds.length === 2 ? 4 : 5;
              const topAllowed = played.slice(0, topN).map((x) => x.heroId);
              if (!validHeroIds.every((hid) => topAllowed.includes(hid))) continue;
              matched.push({
                rank: above + idx + 1,
                accountId: aid,
                accountName: `Jogador #${above + idx + 1}`,
                badgeLevel: null,
                rankedRank: null,
                rankedSubrank: null,
                points: Number(candidates[idx].points),
                topHeroIds: played.slice(0, 3).map((x) => x.heroId),
              });
            }

            if (matched.length > 0) {
              const rankMap = await fetchRanksBatch(matched.map((m) => m.accountId!));
              for (const entry of matched) {
                const row = entry.accountId ? rankMap.get(entry.accountId) : undefined;
                if (!row) continue;
                entry.badgeLevel = typeof row.badge === 'number' && row.badge > 0 ? row.badge : null;
                entry.rankedRank = typeof row.rank === 'number' && row.rank > 0 ? row.rank : null;
                entry.rankedSubrank =
                  typeof row.subrank === 'number' && row.subrank > 0 ? row.subrank : null;
              }
            }

            return matched;
          }
        }
        let baseList: Array<Record<string, unknown>> = [];

        if (region === 'Global') {
          const endpoints =
            validHeroIds.length > 0
              ? REGIONAL_LIST.flatMap((reg) =>
                  validHeroIds.map((hid) => `${DEADLOCK_API_BASE}/v1/leaderboard/${reg}/${hid}`),
                )
              : REGIONAL_LIST.map((reg) => `${DEADLOCK_API_BASE}/v1/leaderboard/${reg}`);
          const regionalResults = await Promise.allSettled(
            endpoints.map((ep) =>
              this.fetchJson<{ entries?: Array<Record<string, unknown>> }>(ep),
            ),
          );
          const buckets = regionalResults
            .filter(
              (r): r is PromiseFulfilledResult<{ entries?: Array<Record<string, unknown>> }> =>
                r.status === 'fulfilled' && Array.isArray(r.value?.entries),
            )
            .map((r) => r.value.entries!.slice(0, 220));

          const seenNames = new Set<string>();
          for (let i = 0; i < 220; i += 1) {
            for (const bucket of buckets) {
              const item = bucket[i];
              if (!item) continue;
              const nameKey =
                typeof item.account_name === 'string' ? item.account_name.trim().toLowerCase() : '';
              if (nameKey && seenNames.has(nameKey)) continue;
              if (nameKey) seenNames.add(nameKey);
              baseList.push(item);
            }
          }
        } else if (validHeroIds.length > 1) {
          const heroResults = await Promise.allSettled(
            validHeroIds.map((hid) =>
              this.fetchJson<{ entries?: Array<Record<string, unknown>> }>(
                `${DEADLOCK_API_BASE}/v1/leaderboard/${region}/${hid}`,
              ),
            ),
          );
          const buckets = heroResults
            .filter(
              (r): r is PromiseFulfilledResult<{ entries?: Array<Record<string, unknown>> }> =>
                r.status === 'fulfilled' && Array.isArray(r.value?.entries),
            )
            .map((r) => r.value.entries!.slice(0, 400));

          const seenNames = new Set<string>();
          for (let i = 0; i < 400; i += 1) {
            for (const bucket of buckets) {
              const item = bucket[i];
              if (!item) continue;
              const nameKey =
                typeof item.account_name === 'string' ? item.account_name.trim().toLowerCase() : '';
              if (nameKey && seenNames.has(nameKey)) continue;
              if (nameKey) seenNames.add(nameKey);
              baseList.push(item);
            }
          }
          baseList = baseList.slice(0, 1000);
        } else {
          const endpoint = validHeroId
            ? `${DEADLOCK_API_BASE}/v1/leaderboard/${region}/${validHeroId}`
            : `${DEADLOCK_API_BASE}/v1/leaderboard/${region}`;
          const raw = await this.fetchJson<{ entries?: Array<Record<string, unknown>> }>(endpoint);
          const list = Array.isArray(raw?.entries) ? raw.entries : [];
          baseList = list.slice(0, 1000);
        }

        const allCandidateIds: number[] = [];
        const candidatesPerEntry = baseList.map((item) => {
          const ids = Array.isArray(item.possible_account_ids)
            ? item.possible_account_ids
                .map((id) => Number(id))
                .filter((id) => Number.isFinite(id) && id > 0)
                .slice(0, 20)
            : typeof item.account_id === 'number' && item.account_id > 0
              ? [item.account_id]
              : [];
          for (const id of ids) allCandidateIds.push(id);
          return ids;
        });

        const rankMap = await fetchRanksBatch(allCandidateIds);

        const resolved: ResolvedRawEntry[] = baseList.map((item, idx) => {
          const candidates = candidatesPerEntry[idx] ?? [];
          let bestId: number | null = candidates.length === 1 ? candidates[0] : null;
          let bestRow: BatchRankRow | null = bestId ? (rankMap.get(bestId) ?? null) : null;
          let bestTier = bestRow
            ? tierOfValues(bestRow.badge ?? null, bestRow.rank ?? null)
            : -1;
          let bestPts =
            typeof bestRow?.last_match?.player_rank_final_flat_progress === 'number'
              ? bestRow.last_match.player_rank_final_flat_progress
              : -1;

          for (const cid of candidates) {
            const row = rankMap.get(cid);
            if (!row) continue;
            const tier = tierOfValues(row.badge ?? null, row.rank ?? null);
            const pts =
              typeof row.last_match?.player_rank_final_flat_progress === 'number'
                ? row.last_match.player_rank_final_flat_progress
                : -1;
            if (tier > bestTier || (tier === bestTier && pts > bestPts)) {
              bestId = cid;
              bestRow = row;
              bestTier = tier;
              bestPts = pts;
            }
          }

          if (!bestId && candidates.length > 0) {
            bestId = candidates[0];
          }

          return {
            rank: Number(item.rank ?? idx + 1),
            accountId: bestId,
            accountName:
              typeof item.account_name === 'string' && item.account_name.trim()
                ? item.account_name.trim()
                : `Jogador #${idx + 1}`,
            badgeLevel: typeof bestRow?.badge === 'number' && bestRow.badge > 0 ? bestRow.badge : null,
            rankedRank: typeof bestRow?.rank === 'number' && bestRow.rank > 0 ? bestRow.rank : null,
            rankedSubrank:
              typeof bestRow?.subrank === 'number' && bestRow.subrank > 0 ? bestRow.subrank : null,
            points: bestPts >= 0 ? bestPts : null,
            topHeroIds: Array.isArray(item.top_hero_ids)
              ? item.top_hero_ids.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
              : [],
          };
        });

        resolved.sort((a, b) => {
          const tierDiff =
            tierOfValues(b.badgeLevel, b.rankedRank) - tierOfValues(a.badgeLevel, a.rankedRank);
          if (tierDiff !== 0) return tierDiff;
          const ptsDiff = (b.points ?? -1) - (a.points ?? -1);
          return ptsDiff !== 0 ? ptsDiff : a.rank - b.rank;
        });

        return resolved.slice(0, 1000);
      },
      true,
    );

    const filteredRaw =
      !snapshot && searchQuery.length >= 2
        ? rawEntries.filter((e) =>
            e.accountName.toLowerCase().includes(searchQuery.toLowerCase()),
          )
        : rawEntries;

    const totalEntries = snapshot ? snapshot.total : filteredRaw.length;
    const totalPages = Math.max(1, Math.ceil(totalEntries / limit));
    const page = snapshot ? snapshot.page : Math.min(requestedPage, totalPages);
    const startIdx = (page - 1) * limit;
    const pageSlice: ResolvedRawEntry[] = snapshot
      ? snapshot.rows.map((row) => ({
          rank: row.rank,
          accountId: row.accountId,
          accountName: `Jogador #${row.rank}`,
          badgeLevel: null,
          rankedRank: null,
          rankedSubrank: null,
          points: row.points,
          topHeroIds: row.topHeroes.slice(0, 3),
        }))
      : filteredRaw.slice(startIdx, startIdx + limit);

    const searchKey = searchQuery ? encodeURIComponent(searchQuery.toLowerCase()) : '';
    const pageCacheKey = `leaderboard_page:v33:${snapshot ? 'snap' : 'raw'}:${region}:h${heroKey}:t${validTier ?? 0}:s${searchKey}:p${page}:l${limit}`;

    const [{ data: pageEntries, fetchedAt }, activeMap] = await Promise.all([
      this.withDbCache<NormalizedLeaderboardEntry[]>(
        pageCacheKey,
        'deadlock-api',
        EXTERNAL_CACHE_TTL_SECONDS.leaderboardPage,
        async () => {
          const entries: NormalizedLeaderboardEntry[] = pageSlice.map((item) => ({
            rank: item.rank,
            accountId: item.accountId,
            accountName: item.accountName,
            avatarUrl: null,
            badgeLevel: item.badgeLevel,
            rankedRank: item.rankedRank,
            rankedSubrank: item.rankedSubrank,
            points: item.points,
            matches: null,
            wins: null,
            losses: null,
            winRate: null,
            topHeroIds: [...item.topHeroIds],
          }));

          const allIds = Array.from(
            new Set(entries.map((e) => e.accountId).filter((id): id is number => id !== null && id > 0)),
          );

          if (allIds.length > 0) {
            const [statsRes, steamRes, rankRes] = await Promise.allSettled([
              this.fetchJson<Array<Record<string, unknown>>>(
                `${DEADLOCK_API_BASE}/v1/players/hero-stats?account_ids=${allIds.join(',')}`,
                25_000,
              ),
              this.fetchJson<Array<Record<string, unknown>>>(
                `${DEADLOCK_API_BASE}/v1/players/steam?account_ids=${allIds.join(',')}`,
              ),
              snapshot ? fetchRanksBatch(allIds) : Promise.resolve(null),
            ]);

            if (rankRes.status === 'fulfilled' && rankRes.value) {
              const rankMap = rankRes.value;
              for (const entry of entries) {
                const row = entry.accountId ? rankMap.get(entry.accountId) : undefined;
                if (!row) continue;
                entry.badgeLevel = typeof row.badge === 'number' && row.badge > 0 ? row.badge : null;
                entry.rankedRank = typeof row.rank === 'number' && row.rank > 0 ? row.rank : null;
                entry.rankedSubrank =
                  typeof row.subrank === 'number' && row.subrank > 0 ? row.subrank : null;
              }
            }

            if (statsRes.status === 'rejected') {
              this.logger.warn(
                `Falha em hero-stats batch: ${statsRes.reason instanceof Error ? statsRes.reason.message : String(statsRes.reason)}`,
              );
            }
            if (steamRes.status === 'rejected') {
              this.logger.warn(
                `Falha em steam batch: ${steamRes.reason instanceof Error ? steamRes.reason.message : String(steamRes.reason)}`,
              );
            }

            if (statsRes.status === 'fulfilled' && Array.isArray(statsRes.value)) {
              const byAccount = new Map<
                number,
                { matches: number; wins: number; heroes: Array<{ heroId: number; matches: number }> }
              >();
              for (const h of statsRes.value) {
                const aid = Number(h.account_id ?? 0);
                const hid = Number(h.hero_id ?? 0);
                const m = Number(h.matches_played ?? h.matches ?? 0);
                const w = Number(h.wins ?? 0);
                if (aid <= 0 || m <= 0) continue;
                const bucket = byAccount.get(aid) ?? { matches: 0, wins: 0, heroes: [] };
                bucket.matches += m;
                bucket.wins += w;
                if (hid > 0) bucket.heroes.push({ heroId: hid, matches: m });
                byAccount.set(aid, bucket);
              }

              for (const entry of entries) {
                if (!entry.accountId) continue;
                const agg = byAccount.get(entry.accountId);
                if (!agg || agg.matches <= 0) continue;
                entry.matches = agg.matches;
                entry.wins = agg.wins;
                entry.losses = Math.max(0, agg.matches - agg.wins);
                entry.winRate = Number(((agg.wins / agg.matches) * 100).toFixed(1));
                if (entry.topHeroIds.length < 3 && agg.heroes.length > 0) {
                  agg.heroes.sort((a, b) => b.matches - a.matches);
                  for (const ph of agg.heroes) {
                    if (!entry.topHeroIds.includes(ph.heroId)) {
                      entry.topHeroIds.push(ph.heroId);
                    }
                    if (entry.topHeroIds.length >= 3) break;
                  }
                }
              }
            }

            if (steamRes.status === 'fulfilled' && Array.isArray(steamRes.value)) {
              const avatarById = new Map<number, string>();
              const nameById = new Map<number, string>();
              for (const row of steamRes.value) {
                const aid = Number(row.account_id ?? 0);
                const av =
                  typeof row.avatarmedium === 'string'
                    ? row.avatarmedium
                    : typeof row.avatar === 'string'
                      ? row.avatar
                      : null;
                if (aid > 0 && av) avatarById.set(aid, av);
                if (aid > 0 && typeof row.personaname === 'string' && row.personaname.trim()) {
                  nameById.set(aid, row.personaname.trim());
                }
              }
              for (const entry of entries) {
                if (entry.accountId !== null) {
                  entry.avatarUrl = avatarById.get(entry.accountId) ?? null;
                  if (snapshot || validHeroIds.length > 0) {
                    entry.accountName = nameById.get(entry.accountId) ?? entry.accountName;
                  }
                }
              }
            }
          }

          return entries;
        },
        true,
      ),
      this.getActiveMatchesMap(),
    ]);

    const nowSec = Math.floor(Date.now() / 1000);
    const enriched = pageEntries.map((entry) => {
      const active = entry.accountId ? activeMap[String(entry.accountId)] : undefined;
      if (!active) return entry;
      const elapsedMin = active.startTime > 0 ? Math.max(1, Math.floor((nowSec - active.startTime) / 60)) : 1;
      return {
        ...entry,
        liveMatchId: active.matchId,
        liveHeroId: active.heroId,
        liveMinutes: elapsedMin,
      };
    });

    return {
      region,
      heroId: validHeroId,
      page,
      totalPages,
      totalEntries,
      entries: enriched,
      fetchedAt,
    };
  }

  async getPlayerbaseOverview(): Promise<PlayerbaseOverviewResponse> {
    const [{ data: daily, fetchedAt }, rankedDistribution, regionRows] = await Promise.all([
      this.withDbCache<Array<{ date: string; players: number; matches: number }>>(
        'playerbase_daily:v1',
        'deadlock-api',
        EXTERNAL_CACHE_TTL_SECONDS.playerbaseDaily,
        async () => {
          const sql =
            "SELECT dateTrunc('day', start_time) AS dia, " +
            'count(DISTINCT account_id) AS jogadores, ' +
            'count(DISTINCT match_id) AS partidas ' +
            'FROM match_player_latest ' +
            'WHERE start_time > now() - INTERVAL 14 DAY ' +
            'GROUP BY dia ORDER BY dia ASC';
          const rows = await this.fetchJson<
            Array<{ dia?: string; jogadores?: number | string; partidas?: number | string }>
          >(
            `${DEADLOCK_API_BASE}/v1/sql?format=json&query=${encodeURIComponent(sql)}`,
            25_000,
          );
          const fresh = Array.isArray(rows)
            ? rows
                .map((r) => ({
                  date: typeof r.dia === 'string' ? r.dia.slice(0, 10) : '',
                  players: Math.max(0, Number(r.jogadores ?? 0)),
                  matches: Math.max(0, Number(r.partidas ?? 0)),
                }))
                .filter((r) => r.date.length === 10)
            : [];

          const historyKey = 'playerbase_daily_history:v1';
          const existing = await this.prisma.externalCache.findUnique({
            where: { key: historyKey },
          });
          const merged = new Map<string, { date: string; players: number; matches: number }>();

          if (existing && Array.isArray(existing.payload)) {
            for (const item of existing.payload as Array<{
              date?: unknown;
              players?: unknown;
              matches?: unknown;
            }>) {
              if (typeof item?.date === 'string' && item.date.length === 10) {
                merged.set(item.date, {
                  date: item.date,
                  players: Math.max(0, Number(item.players ?? 0)),
                  matches: Math.max(0, Number(item.matches ?? 0)),
                });
              }
            }
          }

          for (const item of fresh) {
            const prev = merged.get(item.date);
            merged.set(item.date, {
              date: item.date,
              players: Math.max(prev?.players ?? 0, item.players),
              matches: Math.max(prev?.matches ?? 0, item.matches),
            });
          }

          const allDays = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
          if (allDays.length > 0) {
            const now = new Date();
            await this.prisma.externalCache.upsert({
              where: { key: historyKey },
              create: {
                key: historyKey,
                source: 'deadlock-api',
                payload: allDays as unknown as Prisma.InputJsonValue,
                fetchedAt: now,
                expiresAt: new Date('2099-01-01T00:00:00.000Z'),
              },
              update: {
                payload: allDays as unknown as Prisma.InputJsonValue,
                fetchedAt: now,
                expiresAt: new Date('2099-01-01T00:00:00.000Z'),
              },
            });
          }

          return allDays;
        },
        true,
      ),
      this.getRankDistribution('Global'),
      this.prisma.$queryRaw<Array<{ region: string | null; cnt: bigint }>>`
        SELECT COALESCE(region, 'Desconhecida') AS region, COUNT(*)::bigint AS cnt
        FROM leaderboard_snapshot
        GROUP BY COALESCE(region, 'Desconhecida')
        ORDER BY cnt DESC`.catch(() => []),
    ]);

    return {
      daily,
      rankedDistribution,
      regions: regionRows.map((r) => ({
        region: r.region || 'Desconhecida',
        players: Number(r.cnt ?? 0),
      })),
      fetchedAt,
    };
  }

  async getRankDistribution(rawRegion?: string): Promise<RankDistributionResponse> {
    const region =
      rawRegion && rawRegion !== 'Global' && ALLOWED_REGIONS.has(rawRegion)
        ? rawRegion
        : 'Global';

    if (region !== 'Global') {
      try {
        const maxTierSql = Prisma.raw(String(MAX_RANK_TIER));
        const maxTierThresholdSql = Prisma.raw(
          String(RANK_POINTS_PER_TIER * (MAX_RANK_TIER - 1)),
        );
        const stepSql = Prisma.raw(String(RANK_POINTS_PER_TIER));
        const snapRows = await this.prisma.$queryRaw<Array<{ tier: number; cnt: bigint }>>`
          SELECT
            LEAST(${maxTierSql}, GREATEST(1, CASE WHEN points >= ${maxTierThresholdSql} THEN ${maxTierSql} ELSE (points / ${stepSql})::int + 1 END))::int AS tier,
            COUNT(*)::bigint AS cnt
          FROM leaderboard_snapshot
          WHERE region = ${region}
          GROUP BY 1`;

        if (snapRows.length > 0) {
          const byTier = new Map<number, number>();
          let totalPlayers = 0;
          for (const r of snapRows) {
            const count = Number(r.cnt ?? 0);
            if (r.tier >= 1 && r.tier <= MAX_RANK_TIER && count > 0) {
              byTier.set(r.tier, count);
              totalPlayers += count;
            }
          }
          const tiers: RankDistributionTier[] = [];
          for (let t = MAX_RANK_TIER; t >= 1; t -= 1) {
            tiers.push({ tier: t, uniquePlayers: byTier.get(t) ?? 0 });
          }
          return { totalPlayers, tiers, fetchedAt: new Date().toISOString() };
        }
      } catch (err) {
        this.logger.warn(
          `Distribuição regional indisponível (${region}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const { data, fetchedAt } = await this.withDbCache<{
      totalPlayers: number;
      tiers: RankDistributionTier[];
    }>('rank_distribution:v3:14d', 'deadlock-api', 3600, async () => {
      const minTs = Math.floor(Date.now() / 1000) - 14 * 86400;
      const rows = await this.fetchJson<
        Array<{ badge_level?: number; unique_players?: number }>
      >(`${DEADLOCK_API_BASE}/v1/analytics/badge-distribution?min_unix_timestamp=${minTs}`);

      const byTier = new Map<number, number>();
      const bySubrank = new Map<string, number>();
      let totalPlayers = 0;

      if (Array.isArray(rows)) {
        for (const r of rows) {
          const level = Number(r.badge_level ?? 0);
          const count = Number(r.unique_players ?? 0);
          const tier = Math.floor(level / 10);
          const subrank = level % 10;
          if (tier >= 1 && tier <= 11 && count > 0) {
            byTier.set(tier, (byTier.get(tier) ?? 0) + count);
            if (subrank >= 1 && subrank <= 6) {
              const key = `${tier}:${subrank}`;
              bySubrank.set(key, (bySubrank.get(key) ?? 0) + count);
            }
            totalPlayers += count;
          }
        }
      }

      const tiers: RankDistributionTier[] = [];
      for (let t = 11; t >= 1; t -= 1) {
        const subranks = [1, 2, 3, 4, 5, 6].map((sub) => ({
          subrank: sub,
          uniquePlayers: bySubrank.get(`${t}:${sub}`) ?? 0,
        }));
        tiers.push({ tier: t, uniquePlayers: byTier.get(t) ?? 0, subranks });
      }

      return { totalPlayers, tiers };
    });

    return { ...data, fetchedAt };
  }

  async getMatchDetail(rawMatchId: string): Promise<NormalizedMatchDetail> {
    if (!/^\d+$/.test(rawMatchId.trim())) {
      throw new BadRequestException('Match ID inválido.');
    }
    const matchId = Number(rawMatchId.trim());
    const cacheKey = `match:${matchId}`;

    const { data, fetchedAt } = await this.withDbCache<Omit<NormalizedMatchDetail, 'fetchedAt'>>(
      cacheKey,
      'deadlock-api',
      EXTERNAL_CACHE_TTL_SECONDS.matchDetail,
      async () => {
        const raw = await this.fetchJson<{
          match_info?: Record<string, unknown>;
        }>(`${DEADLOCK_API_BASE}/v1/matches/${matchId}/metadata`);
        const info = raw?.match_info ?? {};
        const rawPlayers = Array.isArray(info.players) ? (info.players as Array<Record<string, unknown>>) : [];

        const players: NormalizedMatchPlayer[] = rawPlayers.map((p) => {
          const statsArr = Array.isArray(p.stats) ? (p.stats as Array<Record<string, unknown>>) : [];
          const lastStat = statsArr.length > 0 ? statsArr[statsArr.length - 1] : {};
          const rawItems = Array.isArray(p.items) ? (p.items as Array<Record<string, unknown>>) : [];

          return {
            accountId: Number(p.account_id ?? 0),
            heroId: Number(p.hero_id ?? 0),
            team: Number(p.team ?? 0),
            kills: Number(p.kills ?? 0),
            deaths: Number(p.deaths ?? 0),
            assists: Number(p.assists ?? 0),
            netWorth: Number(lastStat.net_worth ?? p.net_worth ?? 0),
            lastHits: Number(p.last_hits ?? 0),
            denies: Number(p.denies ?? 0),
            heroDamage: Number(lastStat.player_damage ?? 0),
            objDamage: Number(lastStat.boss_damage ?? 0),
            healing: Number(lastStat.player_healing ?? 0),
            items: rawItems
              .map((it) => Number(it.item_id ?? 0))
              .filter((id) => Number.isFinite(id) && id > 0),
          };
        });

        return {
          matchId,
          durationSec: Number(info.duration_s ?? 0),
          startTime: Number(info.start_time ?? 0),
          winningTeam: Number(info.winning_team ?? 0),
          gameMode: (info.game_mode as string | number | null) ?? null,
          players,
        };
      },
    );

    return { ...data, fetchedAt };
  }

  private decodePatchEntities(text: string): string {
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/\\\[/g, '[')
      .replace(/\\\]/g, ']');
  }

  private stripPatchInlineTags(raw: string): string {
    return this.decodePatchEntities(
      raw.replace(/\[\/?[a-z0-9*]+(?:=[^\]]*|\s+[^\]]*)?\]/gi, ''),
    ).trim();
  }

  private extractPatchTranslatableLines(title: string, rawContent: string): string[] {
    let normalized = rawContent
      .replace(/\r\n/g, '\n')
      .replace(/\\\[/g, '[')
      .replace(/\\\]/g, ']');

    normalized = normalized
      .replace(/\[url=[^\]]+\]\s*\[img(?:\s+src="[^"]*")?\][\s\S]*?\[\/img\]\s*\[\/url\]/gi, '\n')
      .replace(/\[img(?:\s+src="[^"]*")?\][\s\S]*?\[\/img\]/gi, '\n')
      .replace(/\[h3\]([\s\S]*?)\[\/h3\]/gi, (_m, inner: string) => `\n@@H3@@${this.stripPatchInlineTags(inner)}\n`)
      .replace(/\[list\]/gi, '\n')
      .replace(/\[\/list\]/gi, '\n')
      .replace(/\[\*\]/gi, '\n@@LI@@')
      .replace(/\[\/?p\]/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n');

    const unique = new Set<string>();
    const add = (value: string) => {
      const clean = value.trim();
      if (clean) unique.add(clean);
    };

    add(title);

    for (const rawLine of normalized.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('@@H3@@')) {
        add(trimmed.slice(6));
        continue;
      }

      if (trimmed.startsWith('@@LI@@')) {
        add(this.stripPatchInlineTags(trimmed.slice(6)));
        continue;
      }

      const plainLine = this.stripPatchInlineTags(trimmed);
      if (!plainLine || /^-{5,}$/.test(plainLine)) continue;

      const secMatch = plainLine.match(/^\[([^\]]{2,60})\]$/);
      const boldSecMatch = !secMatch
        ? trimmed.match(
            /^\[b\]\s*(General|Items|Heroes|Bug\s*Fixes|Gameplay|Map|Misc|Miscellaneous|UI|Audio|Visuals)\s*:?\s*\[\/b\]$/i,
          )
        : null;
      if (secMatch || boldSecMatch) {
        add((secMatch?.[1] ?? boldSecMatch?.[1] ?? '').trim());
        continue;
      }

      if (/^-{1,2}\s+/.test(trimmed) || /^•\s+/.test(trimmed) || /^-{1,2}\s+/.test(plainLine) || /^•\s+/.test(plainLine)) {
        const withoutDash = trimmed.replace(/^(\[(?:b|i|u)\])*\s*(?:--|[-•])\s+/i, '$1');
        add(this.stripPatchInlineTags(withoutDash));
        continue;
      }

      add(plainLine);
    }

    return Array.from(unique);
  }

  private parseJsonTranslationItems(
    rawContent: string,
    batch: string[],
    providerName: string,
  ): PatchBatchTranslationResult {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');

    const parsed = JSON.parse(cleaned) as {
      items?: Record<string, unknown>;
      impacts?: Record<string, unknown>;
    };
    const outItems = parsed?.items;
    if (!outItems || typeof outItems !== 'object') {
      throw new Error(`Formato JSON inválido retornado por ${providerName}.`);
    }

    const rawImpacts =
      parsed?.impacts && typeof parsed.impacts === 'object' ? parsed.impacts : {};
    const validImpacts = new Set<PatchLineImpact>(['buff', 'nerf', 'adj', 'fix']);
    const translations: Record<string, string> = {};
    const impacts: Record<string, PatchLineImpact> = {};

    for (let idx = 0; idx < batch.length; idx += 1) {
      const original = batch[idx];
      const val = outItems[String(idx)];
      const translated =
        typeof val === 'string' && val.trim().length > 0 ? val.trim() : original;

      // Detecta mesclagem/deslocamento da LLM (ex.: título curto absorvendo o parágrafo seguinte)
      if (
        !original.includes('\n') &&
        original.length <= 120 &&
        (/\n\s*\n/.test(translated) ||
          translated.length > Math.max(260, original.length * 4))
      ) {
        throw new Error(
          `${providerName} mesclou entradas adjacentes na chave "${idx}".`,
        );
      }

      translations[original] = translated;

      const impVal = rawImpacts[String(idx)];
      if (typeof impVal === 'string') {
        const normalizedImp = impVal.trim().toLowerCase() as PatchLineImpact;
        if (validImpacts.has(normalizedImp)) {
          impacts[original] = normalizedImp;
        }
      }
    }

    const translatableEntries = batch.filter((s) =>
      /[a-zA-Z]{3,}\s+[a-zA-Z]{2,}/.test(s),
    );
    let unchangedCount = 0;
    for (const orig of translatableEntries) {
      if (translations[orig].toLowerCase() === orig.trim().toLowerCase()) {
        unchangedCount += 1;
      }
    }
    if (
      translatableEntries.length >= 3 &&
      unchangedCount / translatableEntries.length > 0.65
    ) {
      throw new Error(
        `${providerName} retornou lote sem tradução em PT-BR (${unchangedCount}/${translatableEntries.length} inalteradas).`,
      );
    }

    return { translations, impacts };
  }

  private async translateBatchWithOpenAi(
    apiKey: string,
    batch: string[],
  ): Promise<PatchBatchTranslationResult> {
    const inputMap = Object.fromEntries(batch.map((text, idx) => [String(idx), text]));

    const res = await fetch(OPENAI_TRANSLATION_CONFIG.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_TRANSLATION_CONFIG.model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: PATCH_TRANSLATION_SYSTEM_PROMPT,
          },
          {
            role: 'user',
            content: JSON.stringify({ items: inputMap }),
          },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`OpenAI HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }

    const data = (await res.json()) as OpenAiChatResponse;
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('OpenAI retornou resposta vazia.');
    }

    return this.parseJsonTranslationItems(rawContent, batch, 'OpenAI');
  }

  private async translateBatchWithGemini(
    apiKey: string,
    model: string,
    batch: string[],
  ): Promise<PatchBatchTranslationResult> {
    const inputMap = Object.fromEntries(batch.map((text, idx) => [String(idx), text]));

    let lastContentError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch(
        `${GEMINI_TRANSLATION_CONFIG.baseUrl}/${model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: PATCH_TRANSLATION_SYSTEM_PROMPT }],
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: JSON.stringify({ items: inputMap }) }],
              },
            ],
            generationConfig: {
              temperature: attempt === 0 ? 0.1 : 0.2,
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(45_000),
        },
      );

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Gemini HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }

      const data = (await res.json()) as GeminiGenerateResponse;
      const rawContent = data.candidates?.[0]?.content?.parts
        ?.filter((part) => !(part as { thought?: boolean }).thought)
        .map((part) => part.text ?? '')
        .join('');
      if (!rawContent) {
        lastContentError = new Error('Gemini retornou resposta vazia.');
        continue;
      }

      try {
        return this.parseJsonTranslationItems(rawContent, batch, 'Gemini');
      } catch (err) {
        lastContentError = err;
      }
    }

    throw lastContentError instanceof Error
      ? lastContentError
      : new Error('Gemini falhou ao traduzir lote.');
  }

  private async runTranslationBatches(
    lines: string[],
    batchSize: number,
    maxConcurrency: number,
    translateBatch: (batch: string[]) => Promise<PatchBatchTranslationResult>,
  ): Promise<PatchBatchTranslationResult> {
    const chunks: string[][] = [];
    for (let i = 0; i < lines.length; i += batchSize) {
      chunks.push(lines.slice(i, i + batchSize));
    }

    const translations: Record<string, string> = {};
    const impacts: Record<string, PatchLineImpact> = {};
    for (let i = 0; i < chunks.length; i += maxConcurrency) {
      const group = chunks.slice(i, i + maxConcurrency);
      const results = await Promise.all(group.map((batch) => translateBatch(batch)));
      for (const partial of results) {
        Object.assign(translations, partial.translations);
        Object.assign(impacts, partial.impacts);
      }
    }
    return { translations, impacts };
  }

  async getPatchNoteTranslation(rawGid: string): Promise<PatchNoteTranslationResponse> {
    const gid = rawGid.trim();
    if (!/^\d{6,30}$/.test(gid)) {
      throw new BadRequestException('ID de patch inválido.');
    }

    const cacheKey = `patch_note_ptbr:${gid}:v3`;
    const now = new Date();
    const cached = await this.prisma.externalCache.findUnique({
      where: { key: cacheKey },
    });

    if (cached && cached.expiresAt > now) {
      const payload = cached.payload as unknown as PatchNoteTranslationResponse;
      const titleCorrupted =
        typeof payload?.titlePt === 'string' &&
        (payload.titlePt.includes('\n') || payload.titlePt.length > 220);
      if (!titleCorrupted) {
        return payload;
      }
      this.logger.warn(
        `Cache corrompido detectado para patch ${gid} (titlePt anômalo). Re-traduzindo...`,
      );
    }

    let job = this.inflightTranslations.get(gid);
    if (!job) {
      job = (async (): Promise<PatchNoteTranslationResponse> => {
        try {
          const { data: steamItems } = await this.withDbCache<SteamNewsItemRaw[]>(
        'steam_news_announcements',
        'steam-news',
        EXTERNAL_CACHE_TTL_SECONDS.steamNews,
        async () => {
          const json = await this.fetchJson<SteamNewsApiResponse>(STEAM_NEWS_URL, 15_000);
          return json.appnews?.newsitems ?? [];
        },
        true,
      );

      const target = steamItems.find((item) => String(item.gid ?? '') === gid);
      if (!target || !target.title || !target.contents) {
        throw new NotFoundException('Nota de patch oficial não encontrada.');
      }

      const title = target.title.trim();
      const geminiKey = this.config.get<string>('GEMINI_API_KEY')?.trim();
      const openAiKey = this.config.get<string>('OPENAI_API_KEY')?.trim();

      const providers: Array<{
        source: string;
        batchSize: number;
        maxConcurrency: number;
        translate: (batch: string[]) => Promise<PatchBatchTranslationResult>;
      }> = [];

      if (geminiKey) {
        for (const model of GEMINI_TRANSLATION_CONFIG.models) {
          providers.push({
            source: model,
            batchSize: GEMINI_TRANSLATION_CONFIG.batchSize,
            maxConcurrency: GEMINI_TRANSLATION_CONFIG.maxConcurrency,
            translate: (batch) => this.translateBatchWithGemini(geminiKey, model, batch),
          });
        }
      }
      if (openAiKey) {
        providers.push({
          source: 'openai-gpt-4o-mini',
          batchSize: OPENAI_TRANSLATION_CONFIG.batchSize,
          maxConcurrency: OPENAI_TRANSLATION_CONFIG.maxConcurrency,
          translate: (batch) => this.translateBatchWithOpenAi(openAiKey, batch),
        });
      }

      if (providers.length === 0) {
        return {
          gid,
          available: false,
          titlePt: title,
          translations: {},
          impacts: {},
          fetchedAt: new Date().toISOString(),
        };
      }

      const lines = this.extractPatchTranslatableLines(title, target.contents);
      let batchResult: PatchBatchTranslationResult | null = null;
      let usedSource = providers[0].source;
      let lastError: unknown = null;

      for (const provider of providers) {
        try {
          batchResult = await this.runTranslationBatches(
            lines,
            provider.batchSize,
            provider.maxConcurrency,
            provider.translate,
          );
          usedSource = provider.source;
          break;
        } catch (err) {
          lastError = err;
          this.logger.warn(
            `Provedor ${provider.source} falhou ao traduzir patch ${gid}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (!batchResult) {
        throw lastError instanceof Error ? lastError : new Error('Falha ao traduzir patch.');
      }

      const fetchedAt = new Date();
      const payload: PatchNoteTranslationResponse = {
        gid,
        available: true,
        titlePt: batchResult.translations[title] ?? title,
        translations: batchResult.translations,
        impacts: batchResult.impacts,
        fetchedAt: fetchedAt.toISOString(),
      };

      const expiresAt = new Date(
        fetchedAt.getTime() + EXTERNAL_CACHE_TTL_SECONDS.patchNoteTranslation * 1000,
      );

      await this.prisma.externalCache.upsert({
        where: { key: cacheKey },
        create: {
          key: cacheKey,
          source: usedSource,
          payload: payload as unknown as Prisma.InputJsonValue,
          fetchedAt,
          expiresAt,
        },
        update: {
          source: usedSource,
          payload: payload as unknown as Prisma.InputJsonValue,
          fetchedAt,
          expiresAt,
        },
      });

      return payload;
        } catch (err) {
          if (err instanceof BadRequestException || err instanceof NotFoundException) {
            throw err;
          }
          this.logger.warn(
            `Falha ao traduzir patch ${gid}: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (cached) {
            return cached.payload as unknown as PatchNoteTranslationResponse;
          }
          throw new ServiceUnavailableException('Não foi possível traduzir o patch agora.');
        } finally {
          this.inflightTranslations.delete(gid);
        }
      })();
      this.inflightTranslations.set(gid, job);
    }

    return job;
  }

  async getStatus(): Promise<ExternalDataStatus> {
    const [cachedEntries, latest] = await Promise.all([
      this.prisma.externalCache.count(),
      this.prisma.externalCache.findFirst({
        orderBy: { fetchedAt: 'desc' },
        select: { fetchedAt: true },
      }),
    ]);

    return {
      cacheBackend: 'postgresql',
      cachedEntries,
      lastUpdatedAt: latest?.fetchedAt.toISOString() ?? null,
      sources: [
        {
          id: 'deadlock-api',
          name: 'Deadlock API (Comunitária)',
          baseUrl: DEADLOCK_API_BASE,
          ttlSeconds: EXTERNAL_CACHE_TTL_SECONDS.playerSummary,
        },
      ],
    };
  }
}