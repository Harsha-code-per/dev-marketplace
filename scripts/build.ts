// Builds DeV's marketplace index: popular, maintained plugins, skills and MCP servers from public sources.
//
// Sources:
//   - the official MCP Registry (registry.modelcontextprotocol.io): servers and how to run them
//   - GitHub repos tagged as plugins or skills, and repos that publish a plugin marketplace.json
// Every entry's GitHub repo is checked for stars, license and recent activity. An entry is listed when it has
// at least MIN_STARS stars, a license, a push in the last year and isn't archived, or when verified.json names it.
//
// Output: .dev-plugin/marketplace.json in the common plugin marketplace format, so any compatible agent can add
// this repo as a marketplace. MCP servers become small plugin folders under mcp/. Run: GITHUB_TOKEN=… bun scripts/build.ts

import path from "path"
import fs from "fs/promises"

const ROOT = path.resolve(import.meta.dir, "..")
const MIN_STARS = Number(process.env.MIN_STARS ?? 50)
const MAX_AGE_DAYS = 365
const MAX_SERVERS_PER_REPO = 5
const TOKEN = process.env.GITHUB_TOKEN ?? ""
const PLUGIN_TOPICS = ["claude-code-plugin", "claude-code-plugins", "claude-plugins", "claude-plugin", "plugin-marketplace", "agent-plugins"]
const SKILL_TOPICS = ["agent-skills", "agent-skill", "claude-skills", "claude-skill", "skills-collection"]
const NAME = /^[a-zA-Z0-9][\w.-]*$/
// Marketplaces that are always read, whatever GitHub's search returns: their repos carry no topics, so searching
// never found them. In order, so the first one to use a name keeps it. "verified" gives every entry the badge.
const SOURCES: { repo: string; verified?: boolean }[] = await Bun.file(path.join(ROOT, "sources.json")).json()
const always = new Map(SOURCES.map((item, index) => [item.repo.toLowerCase(), { ...item, index }]))
// What a marketplace entry may say about a plugin itself, for plugins whose own folder doesn't.
const ENTRY_FIELDS = ["version", "strict", "skills", "commands", "agents", "hooks", "mcpServers", "lspServers", "outputStyles"]

type Repo = {
  full: string
  stars: number
  license?: string
  pushedAt: string
  archived: boolean
  description?: string
  marketplace?: string
  skillsDir: boolean
  rootSkill: boolean
}

type Entry = {
  name: string
  description?: string
  source: unknown
  category: "plugin" | "skill" | "mcp"
  tags?: string[]
  license?: string
  homepage?: string
  [field: string]: unknown
  metadata: { stars: number; updated: string; repo: string; verified?: boolean; from?: string; needs?: string[] }
}

const verified = new Set<string>(await Bun.file(path.join(ROOT, "verified.json")).json().catch(() => []))

// ---------- GitHub ----------

/**
 * A GitHub API call. Rate limits, 5xx and dropped connections are retried; if one still fails the build stops,
 * so a bad night keeps the previous index instead of publishing one with entries missing. Other 4xx mean "none".
 */
async function gh(url: string, init: RequestInit = {}) {
  let last = "no response"
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(url.startsWith("http") ? url : `https://api.github.com${url}`, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "dev-marketplace-index",
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
        ...init.headers,
      },
    }).catch(() => undefined)
    last = response ? `HTTP ${response.status}` : "connection failed"
    if (response?.status === 403 || response?.status === 429) {
      // Secondary limits send retry-after and no reset time; with neither, a minute is what search needs.
      const after = Number(response.headers.get("retry-after") ?? 0) * 1000
      const reset = Number(response.headers.get("x-ratelimit-reset") ?? 0) * 1000 - Date.now()
      await Bun.sleep(Math.min(Math.max(after, reset, 60_000), 300_000))
      continue
    }
    if (!response || response.status >= 500) {
      await Bun.sleep(2 ** attempt * 1000)
      continue
    }
    if (!response.ok) return undefined
    return response.json() as Promise<any>
  }
  throw new Error(`GitHub request kept failing (${last}): ${url}`)
}

async function searchRepos(query: string) {
  const names: string[] = []
  for (let page = 1; page <= 10; page++) {
    // Later pages only add less-starred repos; if one keeps failing, keep what's found instead of failing the build.
    const data = await gh(`/search/repositories?q=${encodeURIComponent(query)}&sort=stars&per_page=100&page=${page}`).catch(
      (error) => (page === 1 ? Promise.reject(error) : undefined),
    )
    const items = (data?.items ?? []) as { full_name: string }[]
    names.push(...items.map((item) => item.full_name))
    if (items.length < 100) break
    await Bun.sleep(2500) // search allows 30 requests a minute
  }
  return names
}

async function searchMarketplaceFiles() {
  const names: string[] = []
  for (let page = 1; page <= 10; page++) {
    const data = await gh(
      `/search/code?q=${encodeURIComponent("filename:marketplace.json path:.claude-plugin")}&per_page=100&page=${page}`,
    ).catch((error) => (page === 1 ? Promise.reject(error) : undefined))
    const items = (data?.items ?? []) as { repository: { full_name: string } }[]
    names.push(...items.map((item) => item.repository.full_name))
    if (items.length < 100) break
    await Bun.sleep(7000) // code search allows 10 requests a minute
  }
  return names
}

/**
 * Stars, license, activity and plugin/skill layout for many repos: 40 per GraphQL request with file lookups, 100
 * without, 4 requests in flight. The registry alone names ~30k repos, so one request at a time took over 25 minutes.
 */
async function repos(names: string[], withFiles: boolean) {
  const out = new Map<string, Repo>()
  const unique = [...new Map(names.map((name) => [name.toLowerCase(), name])).values()]
  const size = withFiles ? 40 : 100
  const batches = Array.from({ length: Math.ceil(unique.length / size) }, (_, i) => unique.slice(i * size, (i + 1) * size))
  let done = 0
  const worker = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      await fetchBatch(batch)
      done += batch.length
      process.stdout.write(`\r  repos ${done}/${unique.length}`)
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  process.stdout.write("\n")
  return out

  async function fetchBatch(batch: string[]) {
    const fields = `stargazerCount isArchived pushedAt description licenseInfo { spdxId } nameWithOwner${
      withFiles
        ? ` mk: object(expression: "HEAD:.claude-plugin/marketplace.json") { ... on Blob { text } }
            mk2: object(expression: "HEAD:.dev-plugin/marketplace.json") { ... on Blob { text } }
            skills: object(expression: "HEAD:skills") { ... on Tree { entries { type } } }
            root: object(expression: "HEAD:SKILL.md") { id }`
        : ""
    }`
    const query = `{ ${batch
      .map((full, index) => {
        const [owner, name] = full.split("/")
        return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} }`
      })
      .join("\n")} }`
    // GitHub sometimes fails one large query over and over while the rest go through; halve it until it does.
    const data = await gh("/graphql", { method: "POST", body: JSON.stringify({ query }) }).catch(async (error) => {
      if (batch.length === 1) throw error
      const half = Math.ceil(batch.length / 2)
      await fetchBatch(batch.slice(0, half))
      await fetchBatch(batch.slice(half))
      return undefined
    })
    for (const [key, value] of Object.entries(data?.data ?? {}) as [string, any][]) {
      if (!value) continue
      const repo: Repo = {
        full: value.nameWithOwner,
        stars: value.stargazerCount,
        license: value.licenseInfo?.spdxId ?? undefined,
        pushedAt: value.pushedAt,
        archived: value.isArchived,
        description: value.description ?? undefined,
        marketplace: value.mk?.text ?? value.mk2?.text,
        skillsDir: (value.skills?.entries ?? []).some((entry: { type: string }) => entry.type === "tree"),
        rootSkill: Boolean(value.root?.id),
      }
      out.set(repo.full.toLowerCase(), repo)
      // A renamed repo answers under its new name; a lookup still asks for the old one.
      if (!withFiles) out.set(batch[Number(key.slice(1))]!.toLowerCase(), repo)
    }
  }
}

async function rawMarketplace(repo: string) {
  for (const dir of [".claude-plugin", ".dev-plugin"]) {
    const response = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${dir}/marketplace.json`, {
      signal: AbortSignal.timeout(60_000),
    })
    if (response.ok) return response.text()
  }
  throw new Error(`No marketplace.json in ${repo}`)
}

function listed(repo: Repo | undefined, id: string) {
  if (verified.has(id) || (repo && always.has(repo.full.toLowerCase()))) return true
  if (!repo || repo.archived || !repo.license) return false
  if (repo.stars < MIN_STARS) return false
  return Date.now() - Date.parse(repo.pushedAt) < MAX_AGE_DAYS * 86_400_000
}

/**
 * Whether a registry server's publisher plausibly owns the repo it names, whose stars it would show. The registry
 * proves an io.github.<owner> namespace belongs to that GitHub owner, so the repo must be theirs; one listing put
 * its own npm package behind Google's 55k-star repo. A domain namespace (com.acme) is proven by DNS, so the
 * domain's name must appear in the repo's owner or name.
 * ponytail: name-match heuristic for domains; check the npm/PyPI package's repository field if impostors get through.
 */
function owns(serverName: string, repo: string) {
  const namespace = serverName.split("/")[0]!.toLowerCase()
  if (namespace.startsWith("io.github.")) return namespace.slice("io.github.".length) === repo.split("/")[0]!.toLowerCase()
  const key = repo.toLowerCase().replace(/[^a-z0-9]/g, "")
  return namespace
    .split(".")
    .slice(1)
    .map((label) => label.replace(/[^a-z0-9]/g, ""))
    .some((label) => label.length >= 4 && key.includes(label))
}

function githubRepo(url: string | undefined) {
  const match = url?.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/)
  return match ? `${match[1]}/${match[2]}` : undefined
}

/** The GitHub repo a plugin source points at. */
function repoOf(source: unknown) {
  if (!source || typeof source !== "object") return undefined
  const { repo, url } = source as { repo?: string; url?: string }
  if (repo) return repo
  return url && /^[\w.-]+\/[\w.-]+$/.test(url) ? url : githubRepo(url)
}

// ---------- MCP Registry ----------

async function registry() {
  const servers: any[] = []
  let cursor = ""
  for (let page = 0; page < 1000; page++) {
    const url = `https://registry.modelcontextprotocol.io/v0/servers?limit=100&version=latest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
    const data = await registryPage(url)
    servers.push(...(data.servers ?? []).map((item: any) => item.server))
    cursor = data.metadata?.nextCursor ?? ""
    process.stdout.write(`\r  registry ${servers.length}`)
    if (!cursor) break
  }
  process.stdout.write("\n")
  return servers
}

/** One page of the registry, retried; a page that never loads stops the build rather than cutting the list short. */
async function registryPage(url: string): Promise<any> {
  for (let attempt = 0; attempt < 6; attempt++) {
    // A request can stall without failing; the timeout turns that into a retry.
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(() => undefined)
    if (response?.ok) return response.json()
    await Bun.sleep(2 ** attempt * 1000)
  }
  throw new Error(`MCP Registry kept failing: ${url}`)
}

/** How to run a registry server, in the common .mcp.json shape, and the environment variables it needs. */
function runSpec(server: any): { spec: Record<string, unknown>; needs: string[] } | undefined {
  const packages = (server.packages ?? []) as any[]
  const needs = (pkg: any) =>
    (pkg?.environmentVariables ?? []).filter((item: any) => item.isRequired).map((item: any) => String(item.name))
  const stdio = (pkg: any) => !pkg.transport || pkg.transport.type === "stdio"
  const npm = packages.find((pkg) => pkg.registryType === "npm" && stdio(pkg))
  if (npm) return { spec: { command: "npx", args: ["-y", `${npm.identifier}@${npm.version ?? "latest"}`] }, needs: needs(npm) }
  const pypi = packages.find((pkg) => pkg.registryType === "pypi" && stdio(pkg))
  if (pypi)
    return {
      spec: { command: "uvx", args: [pypi.version ? `${pypi.identifier}==${pypi.version}` : pypi.identifier] },
      needs: needs(pypi),
    }
  const oci = packages.find((pkg) => pkg.registryType === "oci" && stdio(pkg))
  if (oci) {
    const image = oci.identifier.includes(":") || !oci.version ? oci.identifier : `${oci.identifier}:${oci.version}`
    const env = needs(oci).flatMap((name) => ["-e", name])
    return { spec: { command: "docker", args: ["run", "-i", "--rm", ...env, image] }, needs: needs(oci) }
  }
  const remote = (server.remotes ?? []).find((item: any) => item.type === "streamable-http" || item.type === "sse")
  if (remote && !/\{[^}]+\}/.test(remote.url)) return { spec: { type: "http", url: remote.url }, needs: [] }
  return undefined
}

// ---------- build ----------

function slug(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 64)
}

const taken = new Set<string>()
function unique(name: string, owner: string) {
  for (const candidate of [name, `${name}-${slug(owner)}`, ...Array.from({ length: 50 }, (_, i) => `${name}-${i + 2}`)])
    if (NAME.test(candidate) && !taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  throw new Error(`no free name for ${name}`)
}

/** `base` is the folder a marketplace keeps its plugins in (metadata.pluginRoot), for sources given by name alone. */
function pluginSource(source: any, repo: string, base = "") {
  if (typeof source === "string") {
    const sub = path.posix.join(source.startsWith("./") ? "" : base, source).replace(/^\.\//, "").replace(/\/$/, "")
    if (sub.includes("..")) return undefined
    return sub === "" || sub === "."
      ? { source: "github", repo }
      : { source: "git-subdir", url: `https://github.com/${repo}.git`, path: sub }
  }
  if (source?.source === "github" || source?.source === "url" || source?.source === "git-subdir") return source
  return undefined
}

async function main() {
  console.log("Collecting candidates")
  // One search at a time: run together, they spent the search allowance before code search began, and the
  // build failed on HTTP 429 most days.
  const pluginRepos: string[] = []
  for (const topic of PLUGIN_TOPICS) pluginRepos.push(...(await searchRepos(`topic:${topic} stars:>=${MIN_STARS}`)))
  const skillRepos: string[] = []
  for (const topic of SKILL_TOPICS) skillRepos.push(...(await searchRepos(`topic:${topic} stars:>=${MIN_STARS}`)))
  // If code search is still refused, the repos the last index found stand in, so a busy day doesn't empty the list.
  const marketplaceRepos = await searchMarketplaceFiles().catch(async (error) => {
    console.log(`  code search failed (${error.message}); using the repos from the last index`)
    const last = await Bun.file(path.join(ROOT, ".dev-plugin", "marketplace.json")).json().catch(() => ({ plugins: [] }))
    return [...new Set((last.plugins as { metadata?: { repo?: string } }[]).flatMap((item) => item.metadata?.repo ?? []))]
  })
  const servers = await registry()
  console.log(`  ${pluginRepos.length} plugin, ${skillRepos.length} skill, ${marketplaceRepos.length} marketplace repos; ${servers.length} MCP servers`)

  console.log("Checking repos")
  const withFiles = await repos(
    [...SOURCES.map((item) => item.repo), ...pluginRepos, ...skillRepos, ...marketplaceRepos, ...verifiedRepos()],
    true,
  )
  // GitHub leaves out the text of a file over 512 KB, which the largest marketplaces are.
  for (const item of SOURCES) {
    const repo = withFiles.get(item.repo.toLowerCase())
    if (!repo) throw new Error(`${item.repo} in sources.json was not found`)
    repo.marketplace = await rawMarketplace(repo.full)
  }
  // Only servers DeV can run (an npm, PyPI or Docker package, or a fixed URL) are worth looking up.
  const runnable = servers.filter((server) => runSpec(server))
  console.log(`  ${runnable.length} of ${servers.length} MCP servers are runnable`)
  const mcpRepos = await repos(runnable.map((server) => githubRepo(server.repository?.url)).filter((item): item is string => !!item), false)

  const entries: Entry[] = []
  const seenSources = new Set<string>()
  const add = (entry: Entry) => {
    // One plugin is often in several lists, each writing its address its own way or pinning another commit.
    // Plugins can also share one folder and differ only in the skills their entry names.
    const where = entry.source as { path?: string }
    const key = JSON.stringify([repoOf(entry.source) ?? entry.source, where.path ?? "", entry.skills ?? null]).toLowerCase()
    if (seenSources.has(key)) return
    seenSources.add(key)
    entries.push(entry)
  }

  // Plugins from the marketplaces popular repos publish, each pointing back at its own repo.
  // A listed marketplace points at other people's repos too; each plugin shows its own repo's stars, not the list's.
  const elsewhere = SOURCES.flatMap((item) => {
    const plugins = JSON.parse(withFiles.get(item.repo.toLowerCase())!.marketplace!).plugins as { source: unknown }[]
    return plugins.flatMap((plugin) => repoOf(plugin.source) ?? [])
  })
  const home = await repos(elsewhere, false)
  const lost = elsewhere.filter((name) => !home.has(name.toLowerCase())).length
  if (lost > elsewhere.length / 4) throw new Error(`GitHub found only ${elsewhere.length - lost} of ${elsewhere.length} plugin repos`)
  const place = (repo: Repo) => always.get(repo.full.toLowerCase())?.index ?? Infinity
  for (const repo of [...withFiles.values()].sort((a, b) => place(a) - place(b) || b.stars - a.stars)) {
    if (!repo.marketplace) continue
    const source = always.get(repo.full.toLowerCase())
    const manifest = (() => {
      try {
        return JSON.parse(repo.marketplace)
      } catch {
        return undefined
      }
    })()
    for (const plugin of (manifest?.plugins ?? []).slice(0, source ? Infinity : 200)) {
      if (typeof plugin?.name !== "string" || !NAME.test(plugin.name)) continue
      const id = `${plugin.name}@${repo.full}`
      if (!listed(repo, id)) continue
      const from = pluginSource(plugin.source, repo.full, manifest.metadata?.pluginRoot)
      if (!from) continue
      const where = repoOf(from)?.toLowerCase()
      const own = home.get(where ?? "") ?? (source && where && where !== repo.full.toLowerCase() ? undefined : repo)
      if (!own) continue // Its repo was deleted or made private, so it can't be installed any more.
      const fields = Object.fromEntries(ENTRY_FIELDS.flatMap((key) => (plugin[key] === undefined ? [] : [[key, plugin[key]]])))
      add({
        ...fields,
        name: unique(slug(plugin.name), repo.full.split("/")[0]!),
        description: plugin.description ?? repo.description,
        source: from,
        category: "plugin",
        tags: [...(plugin.tags ?? []), ...(plugin.keywords ?? [])].filter((tag: unknown) => typeof tag === "string").slice(0, 8),
        license: plugin.license ?? own.license,
        homepage: plugin.homepage ?? `https://github.com/${own.full}`,
        metadata: { stars: own.stars, updated: own.pushedAt, repo: own.full, verified: source?.verified || verified.has(repo.full) || undefined, from: manifest.name },
      })
    }
  }

  // Skill collections and single skills that aren't already in a marketplace.
  for (const repo of [...withFiles.values()].sort((a, b) => b.stars - a.stars)) {
    if (repo.marketplace || !(repo.skillsDir || repo.rootSkill) || !listed(repo, repo.full)) continue
    add({
      name: unique(slug(repo.full.split("/")[1]!), repo.full.split("/")[0]!),
      description: repo.description,
      source: { source: "github", repo: repo.full },
      category: "skill",
      license: repo.license,
      homepage: `https://github.com/${repo.full}`,
      metadata: { stars: repo.stars, updated: repo.pushedAt, repo: repo.full, verified: verified.has(repo.full) || undefined },
    })
  }

  // MCP servers: one small plugin folder each, holding how to run it.
  await fs.rm(path.join(ROOT, "mcp"), { recursive: true, force: true })
  const seenServers = new Set<string>()
  // A repo that publishes a plugin already ships its server inside it, and one repo can list over a hundred
  // servers that would all inherit its stars.
  const perRepo = new Map<string, number>(entries.map((entry) => [entry.metadata.repo.toLowerCase(), Infinity]))
  for (const server of runnable) {
    const full = githubRepo(server.repository?.url)
    const repo = full ? mcpRepos.get(full.toLowerCase()) : undefined
    if (!repo || !listed(repo, server.name) || seenServers.has(server.name)) continue
    if (!verified.has(server.name) && !owns(server.name, repo.full)) continue
    const count = perRepo.get(repo.full.toLowerCase()) ?? 0
    if (count >= MAX_SERVERS_PER_REPO) continue
    perRepo.set(repo.full.toLowerCase(), count + 1)
    const run = runSpec(server)
    if (!run) continue
    seenServers.add(server.name)
    const base = slug(server.name.split("/").at(-1)!.replace(/^(mcp-server-|server-)/, "")) || slug(repo.full.split("/")[1]!)
    const name = unique(base.includes("mcp") ? base : `${base}-mcp`, repo.full.split("/")[0]!)
    const dir = path.join(ROOT, "mcp", name)
    await fs.mkdir(path.join(dir, ".dev-plugin"), { recursive: true })
    await Bun.write(
      path.join(dir, ".dev-plugin", "plugin.json"),
      JSON.stringify(
        { name, description: server.description, license: repo.license, mcpServers: { [base || name]: run.spec } },
        null,
        2,
      ) + "\n",
    )
    add({
      name,
      description: [server.title && server.title !== server.name ? server.title + ": " : "", server.description, run.needs.length ? ` Needs ${run.needs.join(", ")} in your environment.` : ""].join(""),
      source: `./mcp/${name}`,
      category: "mcp",
      license: repo.license,
      homepage: server.websiteUrl ?? `https://github.com/${repo.full}`,
      metadata: {
        stars: repo.stars,
        updated: repo.pushedAt,
        repo: repo.full,
        verified: verified.has(server.name) || verified.has(repo.full) || undefined,
        from: server.name,
        ...(run.needs.length ? { needs: run.needs } : {}),
      },
    })
  }

  entries.sort((a, b) => Number(b.metadata.verified ?? 0) - Number(a.metadata.verified ?? 0) || b.metadata.stars - a.metadata.stars)
  const marketplace = {
    $schema: "https://trydev.work/schema/marketplace.json",
    name: "dev",
    owner: { name: "DeV", url: "https://trydev.work" },
    description: "Popular, maintained plugins, skills and MCP servers, rebuilt twice a day from public sources.",
    metadata: { generated: new Date().toISOString(), minStars: MIN_STARS },
    plugins: entries,
  }
  await fs.mkdir(path.join(ROOT, ".dev-plugin"), { recursive: true })
  await Bun.write(path.join(ROOT, ".dev-plugin", "marketplace.json"), JSON.stringify(marketplace, null, 1) + "\n")
  const counts = entries.reduce<Record<string, number>>((all, entry) => ({ ...all, [entry.category]: (all[entry.category] ?? 0) + 1 }), {})
  console.log(`Wrote ${entries.length} entries`, counts)
}

function verifiedRepos() {
  return [...verified].filter((item) => /^[\w.-]+\/[\w.-]+$/.test(item))
}

await main()
