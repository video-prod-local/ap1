import dns from 'node:dns/promises';
import net from 'node:net';
import { ApiError } from '../../exceptions/ApiError.ts';

// ============================================================================
// Links como referência: validação (sem endereços locais/privados — SSRF),
// busca da página e extração de metadados (título, descrição, imagem de capa,
// texto visível). YouTube usa o endpoint público oEmbed (título/autor/capa).
// ============================================================================

export interface LinkMetadata {
  url: string;
  finalUrl: string;
  title: string;
  description: string;
  siteName: string;
  imageUrl: string | null;
  text: string;
}

const MAX_URL_CHARS = 2000;
const MAX_HTML_BYTES = 2_500_000;
const MAX_IMAGE_BYTES = 12_000_000;
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; EstudioLocal/0.1; referencia local)';

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true; // multicast/reservado/broadcast
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean.startsWith('::ffff:')) return isPrivateIpv4(clean.slice(7));
  if (net.isIPv4(clean)) return isPrivateIpv4(clean);
  if (!net.isIPv6(clean)) return true;
  if (clean === '::' || clean === '::1') return true;
  const first = clean.split(':')[0] ?? '';
  const firstValue = parseInt(first.padStart(4, '0').slice(0, 4), 16);
  if (Number.isFinite(firstValue)) {
    if ((firstValue & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
    if ((firstValue & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((firstValue & 0xff00) === 0xff00) return true; // multicast
  }
  return false;
}

/** Valida o link (http/https, sem credenciais, host público — bloqueia localhost e IPs privados). */
export async function validateLinkUrl(raw: string): Promise<URL> {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw ApiError.badRequest('Cole um link (URL) para analisar.', 'LINK_INVALID');
  if (trimmed.length > MAX_URL_CHARS) throw ApiError.badRequest(`O link é longo demais (máximo ${MAX_URL_CHARS} caracteres).`, 'LINK_INVALID');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw ApiError.badRequest('Link inválido. Cole uma URL completa começando por http:// ou https://.', 'LINK_INVALID');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw ApiError.badRequest('Só links http:// ou https:// podem ser analisados.', 'LINK_INVALID');
  }
  if (url.username || url.password) {
    throw ApiError.badRequest('Remova usuário/senha do link antes de analisar.', 'LINK_INVALID');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw ApiError.badRequest('Link sem endereço de site.', 'LINK_INVALID');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
    throw ApiError.badRequest('Esse endereço é local/privado e não pode ser analisado por segurança.', 'LINK_BLOCKED');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw ApiError.badRequest('Esse endereço de rede é privado e não pode ser analisado por segurança.', 'LINK_BLOCKED');
    }
    return url;
  }
  try {
    const addresses = await dns.lookup(host, { all: true });
    if (addresses.length > 0 && addresses.some((entry) => isPrivateIp(entry.address))) {
      throw ApiError.badRequest('Esse link aponta para um endereço de rede privado e não pode ser analisado por segurança.', 'LINK_BLOCKED');
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw ApiError.badRequest(`Não foi possível encontrar o site "${host}". Verifique o link.`, 'LINK_INVALID');
  }
  return url;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function cleanText(value: string, maxChars: number): string {
  const clean = decodeEntities(String(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tag)) !== null) {
    const name = (match[1] ?? '').toLowerCase();
    const value = match[3] ?? match[4] ?? match[5] ?? '';
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

export function parseLinkMetadata(html: string, baseUrl: string): Omit<LinkMetadata, 'finalUrl'> {
  let finalUrl = baseUrl;
  try {
    finalUrl = new URL(baseUrl).toString();
  } catch {
    /* mantém */
  }
  const metas: Record<string, string> = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(html)) !== null) {
    const attrs = parseAttributes(metaMatch[0]);
    const key = (attrs['property'] || attrs['name'] || attrs['itemprop'] || '').toLowerCase();
    const content = attrs['content'] ?? '';
    if (key && content && !(key in metas)) metas[key] = content;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
  let canonical = baseUrl;
  const canonicalRe = /<link\b[^>]*rel=["']canonical["'][^>]*>/i.exec(html)?.[0];
  if (canonicalRe) {
    const href = parseAttributes(canonicalRe)['href'];
    if (href) {
      try {
        canonical = new URL(href, finalUrl).toString();
      } catch {
        /* mantém */
      }
    }
  }
  const rawTitle = metas['og:title'] || metas['twitter:title'] || titleTag || '';
  const rawDescription =
    metas['og:description'] || metas['twitter:description'] || metas['description'] || metas['summary'] || '';
  const rawSite = metas['og:site_name'] || '';
  let hostname = '';
  try {
    hostname = new URL(finalUrl).hostname.replace(/^www\./i, '');
  } catch {
    hostname = '';
  }
  let imageUrl: string | null = metas['og:image'] || metas['og:image:url'] || metas['og:image:secure_url'] || metas['twitter:image'] || metas['twitter:image:src'] || null;
  if (imageUrl) {
    try {
      imageUrl = new URL(imageUrl, finalUrl).toString();
    } catch {
      imageUrl = null;
    }
  }
  // Texto visível (fallback de descrição quando a página não tem meta description).
  const withoutBoilerplate = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  // Primeiro parágrafo com conteúdo real (evita menus/rodapés em sites como a Wikipédia).
  let paragraph = '';
  const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(withoutBoilerplate)) !== null) {
    const candidate = cleanText((pMatch[1] ?? '').replace(/<[^>]+>/g, ' '), 600);
    if (candidate.length >= 80) {
      paragraph = candidate;
      break;
    }
  }
  const visible = cleanText(withoutBoilerplate.replace(/<[^>]+>/g, ' '), 3000);
  const title = cleanText(rawTitle, 140) || hostname || 'Link';
  const description = cleanText(rawDescription, 400) || cleanText(paragraph || visible, 300);
  const siteName = cleanText(rawSite, 60) || hostname;
  return {
    url: canonical !== baseUrl ? canonical : finalUrl,
    title,
    description,
    siteName,
    imageUrl,
    text: cleanText(paragraph || visible, 900),
  };
}

function isYouTubeUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\.|^m\.|^music\./, '');
  return host === 'youtube.com' || host === 'youtu.be';
}

async function fetchYouTubeOEmbed(url: URL): Promise<Omit<LinkMetadata, 'finalUrl'> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(url.toString())}&format=json`;
    const response = await fetch(endpoint, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: controller.signal });
    if (!response.ok) return null;
    const data = (await response.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
    const title = cleanText(data.title ?? '', 140);
    if (!title) return null;
    const author = cleanText(data.author_name ?? '', 80);
    return {
      url: url.toString(),
      title,
      description: author ? `Vídeo do YouTube do canal ${author}.` : 'Vídeo do YouTube.',
      siteName: 'YouTube',
      imageUrl: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : null,
      text: '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Busca a página do link e extrai título/descrição/imagem de capa/texto. */
export async function fetchLinkMetadata(url: URL): Promise<LinkMetadata> {
  if (isYouTubeUrl(url)) {
    const oembed = await fetchYouTubeOEmbed(url);
    if (oembed) return { ...oembed, finalUrl: url.toString() };
  }
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivateIp(url.hostname)) {
    throw ApiError.badRequest('Endereço privado bloqueado.', 'LINK_BLOCKED');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.7',
      },
    });
    if (!response.ok) {
      throw ApiError.badRequest(`O site respondeu com erro HTTP ${response.status}. Verifique se o link está correto e é público.`, 'LINK_INVALID');
    }
    const finalUrl = response.url || url.toString();
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.startsWith('text/')) {
      throw ApiError.badRequest(
        `O link não é uma página (tipo "${contentType.split(';')[0]}"). Use links de páginas/vídeos ou envie a imagem/vídeo como arquivo.`,
        'LINK_INVALID',
      );
    }
    const length = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(length) && length > MAX_HTML_BYTES) {
      throw ApiError.badRequest('A página do link é grande demais para analisar (limite ~2,5 MB).', 'LINK_INVALID');
    }
    const raw = await response.arrayBuffer();
    if (raw.byteLength > MAX_HTML_BYTES) {
      throw ApiError.badRequest('A página do link é grande demais para analisar (limite ~2,5 MB).', 'LINK_INVALID');
    }
    const html = new TextDecoder('utf-8').decode(raw);
    const parsed = parseLinkMetadata(html, finalUrl);
    return { ...parsed, finalUrl };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw ApiError.badRequest('O site demorou demais para responder (tempo esgotado).', 'LINK_INVALID');
    }
    throw ApiError.badRequest(`Não foi possível acessar o link: ${error instanceof Error ? error.message.slice(0, 160) : 'erro de rede'}.`, 'LINK_INVALID');
  } finally {
    clearTimeout(timer);
  }
}

/** Baixa a imagem de capa do link (para o VLM analisar). Devolve null se falhar. */
export async function downloadLinkImage(imageUrl: string, destAbsolutePath: string): Promise<{ path: string; bytes: number } | null> {
  try {
    const parsed = await validateLinkUrl(imageUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(parsed.toString(), {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': USER_AGENT, Accept: 'image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8' },
      });
      if (!response.ok) return null;
      const length = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(length) && length > MAX_IMAGE_BYTES) return null;
      const raw = new Uint8Array(await response.arrayBuffer());
      if (raw.byteLength === 0 || raw.byteLength > MAX_IMAGE_BYTES) return null;
      const buffer = Buffer.from(raw);
      // Confere a assinatura da imagem (não confia só no Content-Type).
      const { detectImageType } = await import('../../helpers/upload.ts');
      if (!detectImageType(buffer)) return null;
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      await mkdir(path.dirname(destAbsolutePath), { recursive: true });
      await writeFile(destAbsolutePath, buffer);
      return { path: destAbsolutePath, bytes: buffer.length };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}
