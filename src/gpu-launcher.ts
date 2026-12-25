import type { GpuLauncherSource, GpuProcessInfo } from './types'

export interface GpuPidMeta {
  pid: number
  ppid?: number
  loginuid?: number
  sudoUser?: string
  containerId?: string
}

export interface DockerClientProc {
  user: string
  args: string
}

export interface DockerInspectMount {
  source: string
  destination?: string
  rw: boolean
  ownerUid?: number
}

export interface DockerInspectRecord {
  id: string
  name: string
  startedAt?: string
  user?: string
  labels?: Record<string, string>
  env?: string[]
  mounts?: DockerInspectMount[]
}

export interface GpuLauncherResolution {
  launcherUser: string
  launcherSource: GpuLauncherSource
  containerName?: string
}

export interface PreResolvedLauncherEntry {
  launcherUser?: string
  launcherSource?: string
  containerName?: string
}

const VALID_USERNAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/

const IGNORED_OS_USERS = new Set<string>([
  'root',
  'nobody',
  'nogroup',
  'nfsnobody',
  'daemon',
  'bin',
  'sys',
  'sync',
  'games',
  'man',
  'lp',
  'mail',
  'news',
  'uucp',
  'proxy',
  'www-data',
  'backup',
  'list',
  'irc',
  'gnats',
  'systemd-network',
  'systemd-resolve',
  'systemd-timesync',
  'messagebus',
  'syslog',
  '_apt',
  'tss',
  'uuidd',
  'tcpdump',
  'sshd',
  'polkitd',
  'chrony',
  'dbus',
  'avahi',
  'colord',
  'gdm',
  'lightdm',
  'docker',
  'containerd',
  'unknown'
])

const IGNORED_LABEL_ENV_USERS = new Set<string>([
  ...IGNORED_OS_USERS,
  'ubuntu',
  'admin',
  'user',
  'default',
  'sandbox',
  'app',
  'runner',
  'worker'
])

const IGNORED_PATH_DIRS = new Set<string>([
  ...IGNORED_LABEL_ENV_USERS,
  'shared',
  'models',
  'model',
  'datasets',
  'dataset',
  'data',
  'cache',
  'tmp',
  'temp',
  'work',
  'workspace',
  'public',
  'common',
  'weights',
  'weight',
  'hf_cache',
  'huggingface',
  'checkpoints',
  'checkpoint',
  'ckpt',
  'logs',
  'log',
  'output',
  'outputs',
  'out',
  'projects',
  'project',
  'local',
  'home',
  'mnt',
  'opt',
  'var',
  'etc',
  'usr',
  'lib',
  'lib64',
  'dev',
  'proc',
  'sys',
  'run',
  'srv',
  'boot',
  'media',
  'lost+found',
  'ceph',
  'ceph_data',
  'contest_ceph',
  'nfs',
  'nas',
  'storage',
  'store',
  'pool',
  'scratch',
  'eval',
  'runs',
  'images',
  'assets',
  'resources',
  'tools',
  'scripts',
  'code',
  'src',
  'apps',
  'test',
  'tests',
  'archive',
  'archives',
  'staging',
  'dist',
  'build',
  'venv',
  'conda',
  'miniconda3',
  'anaconda3',
  'cuda',
  'nvidia',
  'vllm',
  'sglang',
  'triton',
  'flashinfer',
  'torch',
  'pip',
  'uv',
  'huggingface_cache',
  'hub',
  'common-user',
  'users',
  'system',
  'service',
  'services'
])

const SYSTEM_MOUNT_PREFIXES = [
  '/tmp',
  '/var',
  '/etc',
  '/dev',
  '/proc',
  '/sys',
  '/run',
  '/usr',
  '/lib',
  '/lib64',
  '/opt',
  '/bin',
  '/sbin',
  '/boot',
  '/root'
]

const OWNER_LABEL_KEYS = new Set<string>([
  'owner',
  'user',
  'username',
  'launched_by',
  'launched-by',
  'created_by',
  'created-by',
  'started_by',
  'started-by',
  'com.orca.owner',
  'orca.owner',
  'app.owner',
  'job.owner',
  'run.owner',
  'task.owner'
])

const DIRECT_ENV_USER_KEYS = new Set<string>([
  'OWNER',
  'USER',
  'LOGNAME',
  'SUDO_USER',
  'LAUNCHED_BY',
  'CREATED_BY',
  'USERNAME'
])

const CONTAINER_ID_RE =
  /(?:docker|cri-containerd|containerd|libpod)[-/]([0-9a-f]{12,64})(?:\.scope)?(?:\/|$|\s|\|)/i

const VALID_LAUNCHER_SOURCES = new Set<GpuLauncherSource>([
  'host_proc',
  'loginuid',
  'sudo_user',
  'docker_client',
  'docker_rw_mount',
  'docker_env_label',
  'docker_name',
  'container_root'
])

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isValidNonRootOsUser(candidate: string | undefined | null): candidate is string {
  if (!candidate) return false
  const trimmed = candidate.trim()
  if (!VALID_USERNAME_RE.test(trimmed)) return false
  return !IGNORED_OS_USERS.has(trimmed.toLowerCase())
}

export function isValidLabelEnvUser(candidate: string | undefined | null): candidate is string {
  if (!candidate) return false
  const trimmed = candidate.trim()
  if (!VALID_USERNAME_RE.test(trimmed)) return false
  return !IGNORED_LABEL_ENV_USERS.has(trimmed.toLowerCase())
}

export function extractContainerIdFromCgroup(cgroupText: string | undefined | null): string | undefined {
  if (!cgroupText) return undefined
  const m = cgroupText.match(CONTAINER_ID_RE)
  return m ? m[1].toLowerCase() : undefined
}

export function isSystemMountPath(rawPath: string | undefined | null): boolean {
  if (!rawPath) return true
  const normalized = rawPath.trim().replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  if (normalized === '/') return true
  if (normalized === '/var/run/docker.sock') return true
  for (const prefix of SYSTEM_MOUNT_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

export function extractUserFromHostPath(rawPath: string | undefined | null): string | undefined {
  if (!rawPath) return undefined
  const normalized = rawPath.trim().replace(/\/+/g, '/')
  if (!normalized.startsWith('/')) return undefined

  const patterns: RegExp[] = [
    /^\/home\/([^/]+)(?:\/|$)/,
    /^\/mnt\/disk[^/]*\/home\/([^/]+)(?:\/|$)/,
    /^\/mnt\/disk[^/]*\/([^/]+)(?:\/|$)/,
    /^\/mnt\/(?:data|ceph_data|contest_ceph|nfs|nas|storage|ssd|nvme[^/]*)\/([^/]+)(?:\/|$)/,
    /^\/data\/([^/]+)(?:\/|$)/,
    /^\/workspace\/([^/]+)(?:\/|$)/
  ]

  for (const re of patterns) {
    const m = normalized.match(re)
    if (!m) continue
    let seg = m[1].trim()
    if (!seg) continue
    if (seg.endsWith('_home') && seg.length > 5) {
      seg = seg.slice(0, -5)
    }
    if (!VALID_USERNAME_RE.test(seg)) continue
    if (IGNORED_PATH_DIRS.has(seg.toLowerCase())) continue
    return seg
  }
  return undefined
}

export function parseHostUsersSection(text: string): {
  byUid: Map<number, string>
  knownNames: Set<string>
} {
  const byUid = new Map<number, string>()
  const knownNames = new Set<string>()
  for (const rawLine of (text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const uid = Number(line.slice(0, idx).trim())
    const name = line.slice(idx + 1).trim()
    if (!Number.isInteger(uid) || uid <= 0 || uid >= 65534) continue
    if (!VALID_USERNAME_RE.test(name)) continue
    if (IGNORED_OS_USERS.has(name.toLowerCase())) continue
    byUid.set(uid, name)
    knownNames.add(name)
  }
  return { byUid, knownNames }
}

export function parseGpuPidMetaSection(text: string): Map<number, GpuPidMeta> {
  const map = new Map<number, GpuPidMeta>()
  for (const rawLine of (text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.split('\t')
    const pid = Number(cols[0])
    if (!Number.isInteger(pid) || pid <= 0) continue
    const ppidVal = cols[1] ? Number(cols[1]) : NaN
    const loginuidVal = cols[2] ? Number(cols[2]) : NaN
    const sudoUserRaw = (cols[3] || '').trim()
    const cidRaw = (cols[4] || '').trim().toLowerCase()
    const meta: GpuPidMeta = { pid }
    if (Number.isInteger(ppidVal) && ppidVal > 0) meta.ppid = ppidVal
    if (Number.isInteger(loginuidVal) && loginuidVal >= 0) meta.loginuid = loginuidVal
    if (sudoUserRaw && isValidNonRootOsUser(sudoUserRaw)) meta.sudoUser = sudoUserRaw
    if (/^[0-9a-f]{12,64}$/.test(cidRaw)) {
      meta.containerId = cidRaw
    } else if (cidRaw) {
      const extracted = extractContainerIdFromCgroup(cidRaw)
      if (extracted) meta.containerId = extracted
    }
    map.set(pid, meta)
  }
  return map
}

export function parseDockerClientsSection(text: string): DockerClientProc[] {
  const out: DockerClientProc[] = []
  for (const rawLine of (text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const m = line.match(/^(\S+)\s+(.+)$/)
    if (!m) continue
    out.push({ user: m[1].trim(), args: m[2].trim() })
  }
  return out
}

export function parseDockerInspectSection(text: string): Map<string, DockerInspectRecord> {
  const map = new Map<string, DockerInspectRecord>()
  const trimmed = (text || '').trim()
  if (!trimmed) return map
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) return map
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : ''
      if (!id) continue
      const name = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/, '') : ''
      const startedAt = typeof obj.startedAt === 'string' ? obj.startedAt.trim() : undefined
      const user = typeof obj.user === 'string' ? obj.user.trim() : undefined
      let labels: Record<string, string> | undefined
      if (obj.labels && typeof obj.labels === 'object' && !Array.isArray(obj.labels)) {
        labels = {}
        for (const [k, v] of Object.entries(obj.labels as Record<string, unknown>)) {
          if (typeof v === 'string') labels[k] = v
        }
      }
      const env = Array.isArray(obj.env)
        ? obj.env.filter((e): e is string => typeof e === 'string')
        : undefined
      const mounts: DockerInspectMount[] | undefined = Array.isArray(obj.mounts)
        ? obj.mounts
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            .map((m) => ({
              source: typeof m.source === 'string' ? m.source : '',
              destination: typeof m.destination === 'string' ? m.destination : undefined,
              rw: m.rw === true,
              ownerUid:
                typeof m.ownerUid === 'number' && Number.isInteger(m.ownerUid)
                  ? m.ownerUid
                  : undefined
            }))
        : undefined
      const rec: DockerInspectRecord = { id, name, startedAt, user, labels, env, mounts }
      map.set(id, rec)
      if (id.length >= 12) {
        map.set(id.slice(0, 12), rec)
      }
    }
  } catch {
    // ignore malformed docker inspect JSON
  }
  return map
}

export function parsePreResolvedLaunchersSection(text: string): Map<number, PreResolvedLauncherEntry> {
  const map = new Map<number, PreResolvedLauncherEntry>()
  const trimmed = (text || '').trim()
  if (!trimmed) return map
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const pid = Number(k)
      if (!Number.isInteger(pid) || pid <= 0 || !v || typeof v !== 'object') continue
      const rec = v as Record<string, unknown>
      const launcherUser = typeof rec.launcherUser === 'string' ? rec.launcherUser.trim() : undefined
      const launcherSource =
        typeof rec.launcherSource === 'string' ? rec.launcherSource.trim() : undefined
      const containerName =
        typeof rec.containerName === 'string'
          ? rec.containerName.trim().replace(/^\/+/, '')
          : undefined
      map.set(pid, {
        ...(launcherUser ? { launcherUser } : {}),
        ...(launcherSource ? { launcherSource } : {}),
        ...(containerName ? { containerName } : {})
      })
    }
  } catch {
    // ignore malformed pre-resolved JSON
  }
  return map
}

function stripOuterQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1)
  }
  return token
}

function tokenizeArgsSimple(args: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) tokens.push(cur)
  return tokens
}

function isContainerTokenMatch(token: string, containerName: string, containerId: string): boolean {
  const clean = stripOuterQuotes(token).trim()
  if (!clean) return false
  if (containerName && clean === containerName) return true
  const cidLower = containerId.toLowerCase()
  const tokLower = clean.toLowerCase()
  if (cidLower.length >= 12 && /^[0-9a-f]{12,64}$/.test(tokLower)) {
    const shortCid = cidLower.slice(0, 12)
    return cidLower.startsWith(tokLower) || tokLower.startsWith(shortCid)
  }
  return false
}

const DOCKER_GLOBAL_VALUE_FLAGS = new Set<string>([
  '-H',
  '--host',
  '-c',
  '--context',
  '--config',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey'
])

const DOCKER_EXEC_VALUE_FLAGS = new Set<string>([
  '-e',
  '--env',
  '--env-file',
  '-u',
  '--user',
  '-w',
  '--workdir',
  '--detach-keys'
])

const DOCKER_START_VALUE_FLAGS = new Set<string>([
  '--detach-keys',
  '--checkpoint',
  '--checkpoint-dir'
])

interface ParsedDockerClientInvocation {
  subcommand: 'run' | 'start' | 'exec'
  targets: string[]
}

function parseDockerClientInvocation(args: string): ParsedDockerClientInvocation | null {
  const tokens = tokenizeArgsSimple(args)
  if (tokens.length < 3) return null

  let dockerIdx = -1
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i].split('/').pop() || ''
    if (base === 'docker') {
      // Avoid matching `bash -c "... docker run ..."` shell body
      if (i >= 2 && (tokens[i - 1] === '-c' || tokens[i - 1] === '-lc')) {
        return null
      }
      dockerIdx = i
      break
    }
  }
  if (dockerIdx < 0) return null

  let idx = dockerIdx + 1
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const tok = tokens[idx]
    if (tok.includes('=')) {
      idx++
      continue
    }
    if (DOCKER_GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2
      continue
    }
    idx++
  }

  const sub = tokens[idx]
  if (sub !== 'run' && sub !== 'start' && sub !== 'exec') return null
  const rest = tokens.slice(idx + 1)

  if (sub === 'run') {
    const targets: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]
      if (tok === '--') break
      if (tok === '--name' && i + 1 < rest.length) {
        targets.push(stripOuterQuotes(rest[i + 1]))
        break
      }
      if (tok.startsWith('--name=')) {
        targets.push(stripOuterQuotes(tok.slice(7)))
        break
      }
    }
    return targets.length > 0 ? { subcommand: 'run', targets } : null
  }

  if (sub === 'start') {
    const targets: string[] = []
    let i = 0
    while (i < rest.length) {
      const tok = rest[i]
      if (tok === '--') {
        targets.push(...rest.slice(i + 1).map(stripOuterQuotes))
        break
      }
      if (tok.startsWith('-')) {
        if (!tok.includes('=') && DOCKER_START_VALUE_FLAGS.has(tok)) {
          i += 2
        } else {
          i++
        }
        continue
      }
      targets.push(stripOuterQuotes(tok))
      i++
    }
    return targets.length > 0 ? { subcommand: 'start', targets } : null
  }

  // sub === 'exec'
  let i = 0
  while (i < rest.length) {
    const tok = rest[i]
    if (tok === '--') {
      if (i + 1 < rest.length) {
        return { subcommand: 'exec', targets: [stripOuterQuotes(rest[i + 1])] }
      }
      return null
    }
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && DOCKER_EXEC_VALUE_FLAGS.has(tok)) {
        i += 2
      } else {
        i++
      }
      continue
    }
    return { subcommand: 'exec', targets: [stripOuterQuotes(tok)] }
  }
  return null
}

export function resolveDockerClientUser(
  clients: DockerClientProc[],
  containerName: string,
  containerId: string
): string | undefined {
  if (!clients || clients.length === 0) return undefined
  let execMatchUser: string | undefined

  for (const client of clients) {
    if (!isValidNonRootOsUser(client.user)) continue
    const inv = parseDockerClientInvocation(client.args)
    if (!inv) continue
    const matched = inv.targets.some((t) => isContainerTokenMatch(t, containerName, containerId))
    if (!matched) continue
    if (inv.subcommand === 'run' || inv.subcommand === 'start') {
      return client.user
    }
    if (!execMatchUser) {
      execMatchUser = client.user
    }
  }
  return execMatchUser
}

export function resolveDockerRwMountUser(
  mounts: DockerInspectMount[] | undefined,
  hostUsersByUid: Map<number, string>,
  knownUserNames: Set<string>
): string | undefined {
  if (!mounts || mounts.length === 0) return undefined

  // Strictly only RW === true mounts; NEVER inspect :ro (rw === false) mounts!
  const rwNonSystemMounts = mounts.filter((m) => m.rw === true && !isSystemMountPath(m.source))
  if (rwNonSystemMounts.length === 0) return undefined

  let firstPathUser: string | undefined
  for (const m of rwNonSystemMounts) {
    const extracted = extractUserFromHostPath(m.source)
    if (!extracted) continue
    if (knownUserNames.size > 0 && knownUserNames.has(extracted)) {
      return extracted
    }
    if (!firstPathUser) firstPathUser = extracted
  }
  if (firstPathUser) return firstPathUser

  // Fallback to host directory owner UID on RW === true non-system mounts
  for (const m of rwNonSystemMounts) {
    if (typeof m.ownerUid !== 'number' || !Number.isInteger(m.ownerUid)) continue
    if (m.ownerUid <= 0 || m.ownerUid >= 65534) continue
    const mapped = hostUsersByUid.get(m.ownerUid)
    if (mapped && isValidNonRootOsUser(mapped)) {
      return mapped
    }
  }
  return undefined
}

export function resolveDockerEnvLabelUser(
  rec: DockerInspectRecord | undefined,
  hostUsersByUid: Map<number, string>
): string | undefined {
  if (!rec) return undefined

  if (rec.labels) {
    for (const [k, v] of Object.entries(rec.labels)) {
      if (!OWNER_LABEL_KEYS.has(k.trim().toLowerCase())) continue
      if (isValidLabelEnvUser(v)) return v.trim()
    }
  }

  if (rec.env) {
    let homeUser: string | undefined
    for (const item of rec.env) {
      const eqIdx = item.indexOf('=')
      if (eqIdx <= 0) continue
      const key = item.slice(0, eqIdx).trim()
      const val = item.slice(eqIdx + 1).trim()
      if (!val) continue
      if (DIRECT_ENV_USER_KEYS.has(key)) {
        if (isValidLabelEnvUser(val)) return val
      } else if (key === 'HOME' && !homeUser) {
        homeUser = extractUserFromHostPath(val)
      }
    }
    if (homeUser) return homeUser
  }

  if (rec.user) {
    const userPart = rec.user.split(':')[0]?.trim() || ''
    if (userPart) {
      if (/^\d+$/.test(userPart)) {
        const uid = Number(userPart)
        if (uid > 0 && uid < 65534) {
          const mapped = hostUsersByUid.get(uid)
          if (mapped && isValidNonRootOsUser(mapped)) return mapped
        }
      } else if (isValidLabelEnvUser(userPart)) {
        return userPart
      }
    }
  }

  return undefined
}

export function resolveDockerNameUser(
  containerName: string | undefined,
  knownUserNames: Set<string>
): string | undefined {
  if (!containerName || knownUserNames.size === 0) return undefined
  const candidates = [...knownUserNames]
    .filter(
      (u) =>
        u.length >= 3 &&
        !IGNORED_PATH_DIRS.has(u.toLowerCase()) &&
        !IGNORED_LABEL_ENV_USERS.has(u.toLowerCase())
    )
    .sort((a, b) => b.length - a.length)

  for (const user of candidates) {
    const re = new RegExp(`(?:^|[-_./:])${escapeRegex(user)}(?:$|[-_./:])`, 'i')
    if (re.test(containerName)) {
      return user
    }
  }
  return undefined
}

export function resolveGpuPidLauncher(params: {
  osUser: string
  meta?: GpuPidMeta
  clients: DockerClientProc[]
  inspectById: Map<string, DockerInspectRecord>
  hostUsersByUid: Map<number, string>
  knownUserNames: Set<string>
}): GpuLauncherResolution | undefined {
  const { osUser, meta, clients, inspectById, hostUsersByUid, knownUserNames } = params

  if (meta?.containerId) {
    const cid = meta.containerId.toLowerCase()
    const rec = inspectById.get(cid) || inspectById.get(cid.slice(0, 12))
    const containerName = rec?.name ? rec.name.replace(/^\/+/, '') : undefined

    // Priority 1: live non-root `docker run` / `docker start` / `docker exec` client
    const clientUser = resolveDockerClientUser(clients, containerName || '', cid)
    if (clientUser) {
      return { launcherUser: clientUser, launcherSource: 'docker_client', containerName }
    }

    // Priority 2: RW === true non-system mounts (NEVER :ro mounts!)
    const rwMountUser = resolveDockerRwMountUser(rec?.mounts, hostUsersByUid, knownUserNames)
    if (rwMountUser) {
      return { launcherUser: rwMountUser, launcherSource: 'docker_rw_mount', containerName }
    }

    // Priority 3a: Labels / Env / Config.User
    const envLabelUser = resolveDockerEnvLabelUser(rec, hostUsersByUid)
    if (envLabelUser) {
      return { launcherUser: envLabelUser, launcherSource: 'docker_env_label', containerName }
    }

    // Priority 3b: Container name matches known non-root host username
    const nameUser = resolveDockerNameUser(containerName, knownUserNames)
    if (nameUser) {
      return { launcherUser: nameUser, launcherSource: 'docker_name', containerName }
    }

    // Preserve non-root OS user if container already runs as non-root and inspect was unavailable
    if (osUser && osUser !== 'root' && osUser !== 'unknown' && isValidNonRootOsUser(osUser)) {
      return { launcherUser: osUser, launcherSource: 'host_proc', containerName }
    }

    // Priority 4: Honest fallback (never guess from :ro weights)
    return { launcherUser: 'root', launcherSource: 'container_root', containerName }
  }

  // Non-container host process
  if (osUser && osUser !== 'root' && osUser !== 'unknown') {
    return { launcherUser: osUser, launcherSource: 'host_proc' }
  }

  if (osUser === 'root') {
    if (
      meta?.loginuid !== undefined &&
      Number.isInteger(meta.loginuid) &&
      meta.loginuid > 0 &&
      meta.loginuid < 4294967295
    ) {
      const mapped = hostUsersByUid.get(meta.loginuid)
      if (mapped && isValidNonRootOsUser(mapped)) {
        return { launcherUser: mapped, launcherSource: 'loginuid' }
      }
    }
    if (meta?.sudoUser && isValidNonRootOsUser(meta.sudoUser)) {
      return { launcherUser: meta.sudoUser, launcherSource: 'sudo_user' }
    }
    return { launcherUser: 'root', launcherSource: 'host_proc' }
  }

  return undefined
}

export function normalizeLauncherSource(raw: string | undefined): GpuLauncherSource | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim() as GpuLauncherSource
  return VALID_LAUNCHER_SOURCES.has(trimmed) ? trimmed : undefined
}

export function computeGpuLauncherUsers(processes: GpuProcessInfo[]): string[] | undefined {
  if (!processes || processes.length === 0) return undefined
  const totals = new Map<string, { totalMiB: number; maxMiB: number; order: number }>()
  let seq = 0
  for (const p of processes) {
    const user = (p.launcherUser || p.user || '').trim()
    if (!user || user === 'unknown') continue
    const prev = totals.get(user)
    if (prev) {
      prev.totalMiB += p.usedMiB || 0
      if ((p.usedMiB || 0) > prev.maxMiB) prev.maxMiB = p.usedMiB || 0
    } else {
      totals.set(user, { totalMiB: p.usedMiB || 0, maxMiB: p.usedMiB || 0, order: seq++ })
    }
  }
  if (totals.size === 0) return undefined
  return [...totals.entries()]
    .sort((a, b) => {
      if (b[1].totalMiB !== a[1].totalMiB) return b[1].totalMiB - a[1].totalMiB
      if (b[1].maxMiB !== a[1].maxMiB) return b[1].maxMiB - a[1].maxMiB
      return a[1].order - b[1].order
    })
    .map(([u]) => u)
}
