/**
 * ZapiTV — EpisodeLoadingGuard (Leaf Module — zero project imports)
 *
 * Controle determinístico de geração e posse `(itemKey, season)` para carregamentos
 * assíncronos de episódios em Desktop, Mobile e Smart TV.
 *
 * Previne sistemicamente:
 * - Respostas assíncronas fora de ordem (ex: T1 lento sobrescrevendo T3 recém-carregada)
 * - Alternância rápida de temporadas (T1 -> T2 -> T3 -> T1)
 * - Vazamento entre obras ao trocar de título com o modal aberto (Obra A T1 -> Obra B T1)
 * - Preservação indevida de episódios de outra obra/temporada após erro temporário de rede
 */

export interface EpisodeLoadOwner {
  itemKey: string;
  season: number;
}

export interface EpisodeRequestToken {
  generation: number;
  owner: EpisodeLoadOwner;
}

export function buildEpisodeOwnerKey(item?: {
  id?: string;
  canonicalId?: string;
  tmdbId?: string | number;
  imdbId?: string;
}): string {
  const id = String(item?.id || '').trim().toLowerCase();
  if (id) return id;
  const canonical = String(item?.canonicalId || '').trim().toLowerCase();
  if (canonical) return canonical;
  const tmdb = item?.tmdbId ? `tmdb:${String(item.tmdbId).trim().replace(/^tmdb-?/i, '')}` : '';
  const imdb = item?.imdbId ? `imdb:${String(item.imdbId).trim().toLowerCase()}` : '';
  return [tmdb, imdb].filter(Boolean).join('|') || 'unknown';
}

export class EpisodeLoadingGuard {
  private generation = 0;
  private activeOwner: EpisodeLoadOwner | null = null;
  private loadedOwner: EpisodeLoadOwner | null = null;

  constructor(initialLoadedOwner?: EpisodeLoadOwner | null) {
    if (initialLoadedOwner) {
      this.loadedOwner = { ...initialLoadedOwner };
      this.activeOwner = { ...initialLoadedOwner };
    }
  }

  /**
   * Inicia uma nova requisição de episódios para `(itemKey, season)`, invalidando
   * imediatamente qualquer requisição anterior em voo.
   */
  public beginRequest(owner: EpisodeLoadOwner): EpisodeRequestToken {
    this.generation += 1;
    const normalized: EpisodeLoadOwner = {
      itemKey: owner.itemKey,
      season: owner.season
    };
    this.activeOwner = normalized;
    return {
      generation: this.generation,
      owner: { ...normalized }
    };
  }

  /**
   * Confirma que o token ainda corresponde à geração e ao dono `(itemKey, season)` ativos.
   */
  public isCurrent(token: EpisodeRequestToken): boolean {
    return (
      token.generation === this.generation &&
      this.activeOwner !== null &&
      this.activeOwner.itemKey === token.owner.itemKey &&
      this.activeOwner.season === token.owner.season
    );
  }

  /**
   * Verifica se os episódios atualmente exibidos na interface pertencem exatamente
   * a esta obra e temporada.
   */
  public hasLoaded(owner: EpisodeLoadOwner): boolean {
    return (
      this.loadedOwner !== null &&
      this.loadedOwner.itemKey === owner.itemKey &&
      this.loadedOwner.season === owner.season
    );
  }

  /**
   * Marca `(itemKey, season)` como carregado com sucesso, somente se o token ainda for atual.
   */
  public markLoaded(token: EpisodeRequestToken): boolean {
    if (!this.isCurrent(token)) return false;
    this.loadedOwner = { ...token.owner };
    return true;
  }

  /**
   * Decide com segurança se uma falha transitória de rede pode preservar a lista atual:
   * SOMENTE quando o token ainda é atual E os episódios em tela já pertencem à mesma obra e temporada.
   */
  public shouldPreservePreviousOnError(token: EpisodeRequestToken): boolean {
    return this.isCurrent(token) && this.hasLoaded(token.owner);
  }

  /**
   * Invalida toda a posse anterior (ex: troca explícita de temporada ou troca de título no modal).
   */
  public invalidate(): void {
    this.generation += 1;
    this.activeOwner = null;
    this.loadedOwner = null;
  }

  public getLoadedOwner(): EpisodeLoadOwner | null {
    return this.loadedOwner ? { ...this.loadedOwner } : null;
  }
}
