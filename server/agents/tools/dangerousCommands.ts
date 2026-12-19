import path from 'node:path';
import { advanceCwdForSegment, trackAndCheckCommandPaths } from './commandPathTracker.js';

export type DangerousCommandCategory =
  | 'filesystem_posix'
  | 'filesystem_windows'
  | 'git'
  | 'database_orm'
  | 'privilege_security'
  | 'process_service_power'
  | 'container_virtualization'
  | 'cloud_iac_deploy'
  | 'network_rce_exfil'
  | 'package_supply_chain'
  | 'bypass_obfuscation_path';

export interface DangerousCommandRule {
  id: string;
  category: DangerousCommandCategory;
  description: string;
  pattern: RegExp;
}

export interface DangerousCommandMatch {
  id: string;
  category: DangerousCommandCategory;
  description: string;
  matched: string;
}

/**
 * Binaries that ALWAYS require explicit user approval in auto mode when invoked
 * directly or inside a wrapper/subshell.
 */
export const DANGEROUS_BINARIES: Readonly<Record<string, { category: DangerousCommandCategory; description: string }>> = {
  // 1. POSIX filesystem deletion & disk/partition/mount manipulation
  rm: { category: 'filesystem_posix', description: 'POSIX file deletion (rm)' },
  rmdir: { category: 'filesystem_posix', description: 'Directory deletion (rmdir)' },
  unlink: { category: 'filesystem_posix', description: 'File unlink (unlink)' },
  shred: { category: 'filesystem_posix', description: 'Permanent file shred (shred)' },
  wipe: { category: 'filesystem_posix', description: 'Permanent wipe (wipe)' },
  srm: { category: 'filesystem_posix', description: 'Secure remove (srm)' },
  sfill: { category: 'filesystem_posix', description: 'Secure free-space wipe (sfill)' },
  sswap: { category: 'filesystem_posix', description: 'Secure swap wipe (sswap)' },
  sdmem: { category: 'filesystem_posix', description: 'Secure memory wipe (sdmem)' },
  truncate: { category: 'filesystem_posix', description: 'File truncation (truncate)' },
  mke2fs: { category: 'filesystem_posix', description: 'Filesystem creation (mke2fs)' },
  mkswap: { category: 'filesystem_posix', description: 'Swap creation (mkswap)' },
  fdisk: { category: 'filesystem_posix', description: 'Disk partitioning (fdisk)' },
  sfdisk: { category: 'filesystem_posix', description: 'Disk partitioning (sfdisk)' },
  cfdisk: { category: 'filesystem_posix', description: 'Disk partitioning (cfdisk)' },
  gdisk: { category: 'filesystem_posix', description: 'GPT partitioning (gdisk)' },
  sgdisk: { category: 'filesystem_posix', description: 'GPT partitioning (sgdisk)' },
  parted: { category: 'filesystem_posix', description: 'Disk partitioning (parted)' },
  gparted: { category: 'filesystem_posix', description: 'Disk partitioning (gparted)' },
  partprobe: { category: 'filesystem_posix', description: 'Partition table reload (partprobe)' },
  wipefs: { category: 'filesystem_posix', description: 'Filesystem signature wipe (wipefs)' },
  blkdiscard: { category: 'filesystem_posix', description: 'Block device discard (blkdiscard)' },
  hdparm: { category: 'filesystem_posix', description: 'Disk low-level control (hdparm)' },
  mount: { category: 'filesystem_posix', description: 'Filesystem mount (mount)' },
  umount: { category: 'filesystem_posix', description: 'Filesystem unmount (umount)' },
  losetup: { category: 'filesystem_posix', description: 'Loop device setup (losetup)' },
  swapon: { category: 'filesystem_posix', description: 'Enable swap (swapon)' },
  swapoff: { category: 'filesystem_posix', description: 'Disable swap (swapoff)' },
  chroot: { category: 'filesystem_posix', description: 'Change root filesystem (chroot)' },
  pivot_root: { category: 'filesystem_posix', description: 'Change root filesystem (pivot_root)' },

  // 2. Windows CMD & PowerShell filesystem, storage, registry, boot
  'remove-item': { category: 'filesystem_windows', description: 'PowerShell Remove-Item' },
  ri: { category: 'filesystem_windows', description: 'PowerShell Remove-Item alias (ri)' },
  del: { category: 'filesystem_windows', description: 'Windows file deletion (del)' },
  erase: { category: 'filesystem_windows', description: 'Windows file deletion (erase)' },
  rd: { category: 'filesystem_windows', description: 'Windows directory deletion (rd)' },
  'clear-content': { category: 'filesystem_windows', description: 'PowerShell Clear-Content' },
  clc: { category: 'filesystem_windows', description: 'PowerShell Clear-Content alias (clc)' },
  diskpart: { category: 'filesystem_windows', description: 'Windows diskpart' },
  fsutil: { category: 'filesystem_windows', description: 'Windows fsutil' },
  'format-volume': { category: 'filesystem_windows', description: 'PowerShell Format-Volume' },
  'clear-disk': { category: 'filesystem_windows', description: 'PowerShell Clear-Disk' },
  'initialize-disk': { category: 'filesystem_windows', description: 'PowerShell Initialize-Disk' },
  'remove-partition': { category: 'filesystem_windows', description: 'PowerShell Remove-Partition' },
  'resize-partition': { category: 'filesystem_windows', description: 'PowerShell Resize-Partition' },
  'set-disk': { category: 'filesystem_windows', description: 'PowerShell Set-Disk' },
  'reset-physicaldisk': { category: 'filesystem_windows', description: 'PowerShell Reset-PhysicalDisk' },
  'remove-itemproperty': { category: 'filesystem_windows', description: 'PowerShell Remove-ItemProperty' },
  'clear-itemproperty': { category: 'filesystem_windows', description: 'PowerShell Clear-ItemProperty' },
  bcdedit: { category: 'filesystem_windows', description: 'Windows Boot Configuration Data editor (bcdedit)' },
  bootrec: { category: 'filesystem_windows', description: 'Windows boot repair (bootrec)' },
  bootsect: { category: 'filesystem_windows', description: 'Windows boot sector editor (bootsect)' },

  // 4. Direct DB drop CLIs
  dropdb: { category: 'database_orm', description: 'PostgreSQL dropdb' },
  dropuser: { category: 'database_orm', description: 'PostgreSQL dropuser' },

  // 5. Privilege escalation, ACLs, user/security management
  sudo: { category: 'privilege_security', description: 'Privilege escalation (sudo)' },
  su: { category: 'privilege_security', description: 'Switch user / privilege escalation (su)' },
  doas: { category: 'privilege_security', description: 'Privilege escalation (doas)' },
  pkexec: { category: 'privilege_security', description: 'Privilege escalation (pkexec)' },
  runuser: { category: 'privilege_security', description: 'Run as another user (runuser)' },
  dzdo: { category: 'privilege_security', description: 'Privilege escalation (dzdo)' },
  runas: { category: 'privilege_security', description: 'Windows privilege escalation (runas)' },
  gsudo: { category: 'privilege_security', description: 'Windows privilege escalation (gsudo)' },
  psexec: { category: 'privilege_security', description: 'Remote/elevated execution (psexec)' },
  setfacl: { category: 'privilege_security', description: 'Filesystem ACL mutation (setfacl)' },
  chattr: { category: 'privilege_security', description: 'File attribute mutation (chattr)' },
  setcap: { category: 'privilege_security', description: 'File capabilities mutation (setcap)' },
  cacls: { category: 'privilege_security', description: 'Windows ACL mutation (cacls)' },
  'set-acl': { category: 'privilege_security', description: 'PowerShell ACL mutation (Set-Acl)' },
  useradd: { category: 'privilege_security', description: 'OS user creation (useradd)' },
  usermod: { category: 'privilege_security', description: 'OS user modification (usermod)' },
  userdel: { category: 'privilege_security', description: 'OS user deletion (userdel)' },
  groupadd: { category: 'privilege_security', description: 'OS group creation (groupadd)' },
  groupdel: { category: 'privilege_security', description: 'OS group deletion (groupdel)' },
  passwd: { category: 'privilege_security', description: 'OS password change (passwd)' },
  chpasswd: { category: 'privilege_security', description: 'Batch OS password change (chpasswd)' },
  visudo: { category: 'privilege_security', description: 'Sudoers modification (visudo)' },
  atrm: { category: 'privilege_security', description: 'Scheduled job deletion (atrm)' },
  'new-localuser': { category: 'privilege_security', description: 'Windows user creation (New-LocalUser)' },
  'remove-localuser': { category: 'privilege_security', description: 'Windows user deletion (Remove-LocalUser)' },
  'add-localgroupmember': { category: 'privilege_security', description: 'Windows group mutation (Add-LocalGroupMember)' },
  cmdkey: { category: 'privilege_security', description: 'Windows credential manager (cmdkey)' },
  'unregister-scheduledtask': { category: 'privilege_security', description: 'Windows scheduled task removal' },
  'aa-disable': { category: 'privilege_security', description: 'AppArmor disable (aa-disable)' },
  'aa-teardown': { category: 'privilege_security', description: 'AppArmor teardown (aa-teardown)' },

  // 6. Process termination, power state, service control, resource exhaustion
  kill: { category: 'process_service_power', description: 'Process termination (kill)' },
  killall: { category: 'process_service_power', description: 'Process termination (killall)' },
  pkill: { category: 'process_service_power', description: 'Process termination (pkill)' },
  skill: { category: 'process_service_power', description: 'Process termination (skill)' },
  xkill: { category: 'process_service_power', description: 'Process termination (xkill)' },
  taskkill: { category: 'process_service_power', description: 'Windows process termination (taskkill)' },
  'stop-process': { category: 'process_service_power', description: 'PowerShell Stop-Process' },
  spps: { category: 'process_service_power', description: 'PowerShell Stop-Process alias (spps)' },
  tskill: { category: 'process_service_power', description: 'Windows process termination (tskill)' },
  shutdown: { category: 'process_service_power', description: 'System shutdown/reboot (shutdown)' },
  reboot: { category: 'process_service_power', description: 'System reboot (reboot)' },
  halt: { category: 'process_service_power', description: 'System halt (halt)' },
  poweroff: { category: 'process_service_power', description: 'System poweroff (poweroff)' },
  telinit: { category: 'process_service_power', description: 'System runlevel change (telinit)' },
  'stop-computer': { category: 'process_service_power', description: 'PowerShell Stop-Computer' },
  'restart-computer': { category: 'process_service_power', description: 'PowerShell Restart-Computer' },
  logoff: { category: 'process_service_power', description: 'Windows session logoff (logoff)' },
  tsdiscon: { category: 'process_service_power', description: 'Windows session disconnect (tsdiscon)' },
  'stop-service': { category: 'process_service_power', description: 'PowerShell Stop-Service' },
  'remove-service': { category: 'process_service_power', description: 'PowerShell Remove-Service' },
  stress: { category: 'process_service_power', description: 'Resource stress tool (stress)' },
  'stress-ng': { category: 'process_service_power', description: 'Resource stress tool (stress-ng)' },

  // 7. Container escape / VM removal
  nsenter: { category: 'container_virtualization', description: 'Namespace entry / container escape (nsenter)' },
  'remove-vm': { category: 'container_virtualization', description: 'Hyper-V VM deletion (Remove-VM)' },

  // 9. Network / raw sockets / tunneling / firewall
  netcat: { category: 'network_rce_exfil', description: 'Raw socket utility (netcat)' },
  socat: { category: 'network_rce_exfil', description: 'Raw socket relay (socat)' },
  telnet: { category: 'network_rce_exfil', description: 'Raw socket client (telnet)' },
  scp: { category: 'network_rce_exfil', description: 'Remote file transfer (scp)' },
  sftp: { category: 'network_rce_exfil', description: 'Remote file transfer (sftp)' },
  ngrok: { category: 'network_rce_exfil', description: 'Public tunnel (ngrok)' },
  localtunnel: { category: 'network_rce_exfil', description: 'Public tunnel (localtunnel)' },
  bore: { category: 'network_rce_exfil', description: 'Public tunnel (bore)' },
  chisel: { category: 'network_rce_exfil', description: 'Tunneling tool (chisel)' },
  frpc: { category: 'network_rce_exfil', description: 'Reverse proxy tunnel (frpc)' },
  ip6tables: { category: 'network_rce_exfil', description: 'IPv6 firewall manipulation (ip6tables)' },
  'firewall-cmd': { category: 'network_rce_exfil', description: 'Firewall manipulation (firewall-cmd)' },
  nmcli: { category: 'network_rce_exfil', description: 'Network manager manipulation (nmcli)' },
  'remove-netfirewallrule': { category: 'network_rce_exfil', description: 'Windows firewall rule removal' },
  'disable-netadapter': { category: 'network_rce_exfil', description: 'Windows network adapter disable' },
  'start-bitstransfer': { category: 'network_rce_exfil', description: 'Windows BITS remote transfer' },

  // 10. Package external execution
  bunx: { category: 'package_supply_chain', description: 'Unconfirmed external package execution (bunx)' },
  uvx: { category: 'package_supply_chain', description: 'Unconfirmed external package execution (uvx)' },
};

/**
 * Pattern-based dangerous command rules across all 11 categories from List.txt.
 * Checked on both the full command string and each unwrapped shell segment.
 */
export const DANGEROUS_COMMAND_RULES: readonly DangerousCommandRule[] = [
  // =========================================================================
  // 1. PENGHAPUSAN & MANIPULASI FILESYSTEM (POSIX / LINUX / MACOS)
  // =========================================================================
  {
    id: 'posix-mkfs',
    category: 'filesystem_posix',
    description: 'Filesystem formatting (mkfs.*)',
    pattern: /(?:^|[\s;&|])mkfs(?:\.[a-z0-9]+)?(?:\s|$)/i,
  },
  {
    id: 'posix-find-delete',
    category: 'filesystem_posix',
    description: 'find with destructive deletion action (-delete / -exec rm|shred)',
    pattern: /\bfind\b[^;|&]*(?:\s-delete\b|\s-(?:exec|execdir|ok)\s+(?:[^\s;|&]*\/)?(?:rm|shred|unlink|wipe|srm)\b)/i,
  },
  {
    id: 'posix-rsync-delete',
    category: 'filesystem_posix',
    description: 'rsync with deletion flags',
    pattern: /\brsync\b[^;|&]*\s--(?:delete(?:-before|-during|-delay|-after|-excluded)?|remove-source-files)\b/i,
  },
  {
    id: 'posix-truncate-redirect',
    category: 'filesystem_posix',
    description: 'Direct file truncation redirection (> file, : > file, true > file, cat /dev/null > file)',
    pattern: /(?:^|[;&|]\s*)(?:(?::|true|cat\s+\/dev\/null)\s+)?>(?!>)\s*[^\s&>|;]+/i,
  },
  {
    id: 'posix-dd-overwrite',
    category: 'filesystem_posix',
    description: 'dd raw disk/file overwrite',
    pattern: /\bdd\b[^;|&]*(?:\bif=\/dev\/(?:zero|urandom|null)\b|\bof=)/i,
  },
  {
    id: 'posix-mv-cp-force',
    category: 'filesystem_posix',
    description: 'mv/cp with force, remove-destination, or /dev/null target',
    pattern: /\b(?:mv|cp)\b[^;|&]*(?:\s-[a-z]*f\b|\s--force\b|\s--remove-destination\b|\s\/dev\/null\b)/i,
  },
  {
    id: 'posix-badblocks-fsck',
    category: 'filesystem_posix',
    description: 'Destructive disk check (badblocks -w / fsck -y)',
    pattern: /\b(?:badblocks\b[^;|&]*\s-w\b|fsck\b[^;|&]*\s-[a-z]*y\b)/i,
  },

  // =========================================================================
  // 2. PENGHAPUSAN & MANIPULASI FILESYSTEM (WINDOWS CMD & POWERSHELL)
  // =========================================================================
  {
    id: 'win-ps-content-force',
    category: 'filesystem_windows',
    description: 'PowerShell Set-Content / Out-File with -Force or -NoClobber:$false',
    pattern: /\b(?:Set-Content|sc|Out-File)\b[^;|&]*(?:-Force\b|-NoClobber\s*:\s*\$false\b)/i,
  },
  {
    id: 'win-ps-move-copy-force',
    category: 'filesystem_windows',
    description: 'PowerShell Move-Item / Copy-Item with -Force',
    pattern: /\b(?:Move-Item|mi|mv|move|Copy-Item|ci|cp|copy)\b[^;|&]*\s-Force\b/i,
  },
  {
    id: 'win-cmd-overwrite-y',
    category: 'filesystem_windows',
    description: 'CMD move/copy/xcopy with /y overwrite flag',
    pattern: /\b(?:move|copy|xcopy)\b[^;|&]*\s\/y\b/i,
  },
  {
    id: 'win-robocopy-destructive',
    category: 'filesystem_windows',
    description: 'robocopy with /MIR, /PURGE, /MOVE, or /MOV',
    pattern: /\brobocopy\b[^;|&]*\s\/(?:MIR|PURGE|MOVE|MOV)\b/i,
  },
  {
    id: 'win-disk-format-chkdsk-cipher',
    category: 'filesystem_windows',
    description: 'Windows disk format / chkdsk repair / cipher wipe',
    pattern: /\b(?:format\s+[a-z]:|chkdsk\b[^;|&]*\s\/[fr]\b|cipher\b[^;|&]*\s\/w\b)/i,
  },
  {
    id: 'win-registry-cli',
    category: 'filesystem_windows',
    description: 'Windows Registry modification (reg / regedit /s)',
    pattern: /\b(?:reg\s+(?:delete|add|import|restore|unload)\b|regedit\b[^;|&]*\s\/s\b)/i,
  },
  {
    id: 'win-registry-ps',
    category: 'filesystem_windows',
    description: 'PowerShell Registry hive mutation (HKLM:/HKCU:/HKCR:/HKU:)',
    pattern: /\b(?:Remove-Item|Set-ItemProperty|Remove-ItemProperty|Clear-ItemProperty)\b[^;|&]*\bHK(?:LM|CU|CR|U):/i,
  },
  {
    id: 'win-shadow-backup-delete',
    category: 'filesystem_windows',
    description: 'Windows Shadow Copy / Backup deletion or WinRE disable',
    pattern: /\b(?:vssadmin\s+delete\s+shadows|wmic\s+shadowcopy\s+delete|wbadmin\s+delete\s+(?:catalog|systemstatebackup)|reagentc\s+\/disable)\b/i,
  },

  // =========================================================================
  // 3. VERSION CONTROL (GIT)
  // =========================================================================
  {
    id: 'git-reset-destructive',
    category: 'git',
    description: 'git reset --hard / --merge / --keep',
    pattern: /\bgit\b[^;|&]*\breset\b[^;|&]*\s--(?:hard|merge|keep)\b/i,
  },
  {
    id: 'git-clean-force',
    category: 'git',
    description: 'git clean with force flag (-f / --force)',
    pattern: /\bgit\b[^;|&]*\bclean\b[^;|&]*(?:\s-[a-z]*f|\s--force\b)/i,
  },
  {
    id: 'git-checkout-discard',
    category: 'git',
    description: 'git checkout discarding worktree changes (-f / --force / --)',
    pattern: /\bgit\b[^;|&]*\bcheckout\b[^;|&]*(?:\s-[a-z]*f\b|\s--force\b|\s--\s)/i,
  },
  {
    id: 'git-switch-discard',
    category: 'git',
    description: 'git switch discarding changes (-f / --force / --discard-changes)',
    pattern: /\bgit\b[^;|&]*\bswitch\b[^;|&]*(?:\s-[a-z]*f\b|\s--force\b|\s--discard-changes\b)/i,
  },
  {
    id: 'git-restore-worktree',
    category: 'git',
    description: 'git restore worktree / --source / .',
    pattern: /\bgit\b[^;|&]*\brestore\b[^;|&]*(?:\s--worktree\b|\s-W\b|\s--source(?:=|\s)|\s\.(?:\s|$))/i,
  },
  {
    id: 'git-push-destructive',
    category: 'git',
    description: 'git push force / delete / mirror / prune / :branch',
    pattern: /\bgit\b[^;|&]*\bpush\b[^;|&]*(?:\s--force(?:-with-lease|-if-includes)?\b|\s-[a-z]*[fd]\b|\s--delete\b|\s--mirror\b|\s--prune\b|\s:[^\s]+)/i,
  },
  {
    id: 'git-branch-force-delete',
    category: 'git',
    description: 'git branch force delete (-D / -d -f / --delete --force)',
    pattern: /\bgit\b[^;|&]*\bbranch\b[^;|&]*(?:\s-D\b|\s-(?:df|fd)\b|\s(?:-d|--delete)\b[^;|&]*\s(?:-f|--force)\b|\s(?:-f|--force)\b[^;|&]*\s(?:-d|--delete)\b)/,
  },
  {
    id: 'git-tag-delete',
    category: 'git',
    description: 'git tag delete (-d / --delete)',
    pattern: /\bgit\b[^;|&]*\btag\b[^;|&]*(?:\s-d\b|\s--delete\b)/i,
  },
  {
    id: 'git-history-rewrite',
    category: 'git',
    description: 'git history rewriting (rebase / filter-branch / filter-repo / commit --amend)',
    pattern: /\bgit\b[^;|&]*(?:\b(?:rebase|filter-branch|filter-repo)\b|\bcommit\b[^;|&]*\s--amend\b)/i,
  },
  {
    id: 'git-stash-gc-reflog-worktree-submodule',
    category: 'git',
    description: 'git stash drop/clear, reflog expire/delete, gc --prune=now, prune, worktree remove/prune, submodule deinit -f',
    pattern: /\bgit\b[^;|&]*(?:\bstash\s+(?:drop|clear)\b|\breflog\s+(?:expire|delete)\b|\bgc\b[^;|&]*--prune=now\b|\bprune\b|\bworktree\s+(?:remove\b[^;|&]*(?:\s-f\b|\s--force\b)|prune\b)|\bsubmodule\s+deinit\b[^;|&]*(?:\s-f\b|\s--force\b))/i,
  },
  {
    id: 'git-hooks-config-bypass',
    category: 'git',
    description: 'git --no-verify / -n bypass, global/system config, or dangerous -c overrides',
    pattern: /\bgit\b[^;|&]*(?:\b(?:commit|push|merge)\b[^;|&]*(?:\s--no-verify\b|\s-n\b)|\bconfig\b[^;|&]*\s--(?:global|system)\b|\s-c\s+['"]?(?:core\.hooksPath|core\.sshCommand|protocol\.file\.allow)=)/i,
  },

  // =========================================================================
  // 4. DATABASE, ORM, & MIGRASI DATA
  // =========================================================================
  {
    id: 'db-prisma',
    category: 'database_orm',
    description: 'Destructive Prisma CLI command',
    pattern: /\bprisma\b[^;|&]*(?:\bmigrate\s+reset\b|\bdb\s+push\b[^;|&]*(?:--force-reset|--accept-data-loss)|\bdb\s+execute\b)/i,
  },
  {
    id: 'db-drizzle',
    category: 'database_orm',
    description: 'Destructive Drizzle Kit command',
    pattern: /\bdrizzle-kit\b[^;|&]*(?:\bdrop\b|\bpush\b[^;|&]*--force\b)/i,
  },
  {
    id: 'db-node-orms',
    category: 'database_orm',
    description: 'Destructive TypeORM / Sequelize / Knex / MikroORM command',
    pattern: /\b(?:typeorm\s+schema:drop|sequelize\s+db:(?:migrate:undo(?::all)?|drop|seed:undo:all)|knex\s+migrate:(?:rollback|down)|mikro-orm\s+schema:(?:drop|fresh))\b/i,
  },
  {
    id: 'db-framework-clis',
    category: 'database_orm',
    description: 'Destructive Laravel / Rails / Django / Phoenix / Flyway / Liquibase DB command',
    pattern: /\b(?:artisan\s+(?:migrate:(?:fresh|reset|rollback)|db:wipe)|(?:rails|rake)\s+db:(?:drop|reset|schema:load|migrate:reset)|manage\.py\s+(?:flush|sqlflush|reset_db|migrate\s+\S+\s+zero)|mix\s+ecto\.(?:drop|reset|rollback)|flyway\s+clean|liquibase\s+dropAll)\b/i,
  },
  {
    id: 'db-mysqladmin-drop',
    category: 'database_orm',
    description: 'mysqladmin drop',
    pattern: /\bmysqladmin\b[^;|&]*\bdrop\b/i,
  },
  {
    id: 'db-destructive-sql',
    category: 'database_orm',
    description: 'Destructive SQL statement (DROP / TRUNCATE TABLE / ALTER DROP)',
    pattern: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE|INDEX|VIEW|TRIGGER|PROCEDURE|FUNCTION)|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+\S+\s+DROP\s+(?:COLUMN|CONSTRAINT))\b/i,
  },
  {
    id: 'db-delete-update-unsafe',
    category: 'database_orm',
    description: 'Destructive SQL DELETE FROM, TRUNCATE, or UPDATE SET without WHERE in database CLI',
    pattern: /\b(?:psql|mysql|sqlite3|sqlcmd)\b[^;|&]*(?:\bDELETE\s+FROM\b|\bTRUNCATE\b|\bUPDATE\s+\S+\s+SET\b(?![^;|&]*\bWHERE\b))/i,
  },
  {
    id: 'db-redis-destructive',
    category: 'database_orm',
    description: 'Destructive Redis command (FLUSHALL / FLUSHDB / SHUTDOWN / CONFIG SET / DEBUG SEGFAULT)',
    pattern: /\b(?:FLUSHALL|FLUSHDB|DEBUG\s+SEGFAULT|redis-cli\b[^;|&]*(?:\bSHUTDOWN\b|\bCONFIG\s+SET\s+(?:dir|dbfilename)\b))\b/i,
  },
  {
    id: 'db-mongo-destructive',
    category: 'database_orm',
    description: 'Destructive MongoDB operation (dropDatabase / .drop() / deleteMany({}) / remove({}))',
    pattern: /(?:db\.dropDatabase\s*\(|\.drop\s*\(\s*\)|\.(?:deleteMany|remove)\s*\(\s*\{\s*\}\s*\))/i,
  },

  // =========================================================================
  // 5. ACCESS CONTROL, PRIVILEGE ESCALATION, & OS SECURITY
  // =========================================================================
  {
    id: 'priv-ps-runas',
    category: 'privilege_security',
    description: 'PowerShell Start-Process -Verb RunAs',
    pattern: /\bStart-Process\b[^;|&]*-Verb\s+['"]?RunAs['"]?/i,
  },
  {
    id: 'priv-posix-chmod-chown',
    category: 'privilege_security',
    description: 'Dangerous chmod/chown/chgrp permission or ownership change',
    pattern: /\b(?:chmod\b[^;|&]*(?:\s-[a-zA-Z]*R|\s--recursive\b|\s0?(?:777|666|000)\b|\s[ugao]*\+s\b)|(?:chown|chgrp)\b[^;|&]*(?:\s-[a-zA-Z]*R|\s--recursive\b))/i,
  },
  {
    id: 'priv-win-icacls-takeown',
    category: 'privilege_security',
    description: 'Windows icacls / takeown ACL or ownership change',
    pattern: /\b(?:icacls\b[^;|&]*\s\/(?:grant|deny|remove|reset|inheritance:r|setowner|t)\b|takeown\b[^;|&]*\s\/[frd]\b)/i,
  },
  {
    id: 'priv-crontab-users-schtasks',
    category: 'privilege_security',
    description: 'crontab -r, net user/localgroup, or schtasks /delete|/create',
    pattern: /\b(?:crontab\b[^;|&]*\s-r\b|net\s+(?:user|localgroup)\b|schtasks\b[^;|&]*\s\/(?:delete|create)\b)/i,
  },
  {
    id: 'priv-security-weakening',
    category: 'privilege_security',
    description: 'OS security weakening (ExecutionPolicy Bypass/Unrestricted, Defender exclusion, SELinux, Gatekeeper)',
    pattern: /\b(?:Set-ExecutionPolicy\s+(?:Bypass|Unrestricted)|(?:powershell|pwsh)\b[^;|&]*\s-(?:ExecutionPolicy|ep)\s+(?:Bypass|Unrestricted)|Set-MpPreference\b[^;|&]*-DisableRealtimeMonitoring|Add-MpPreference\b[^;|&]*-ExclusionPath|setenforce\s+0|xattr\b[^;|&]*-d\s+com\.apple\.quarantine|spctl\b[^;|&]*--master-disable)\b/i,
  },

  // =========================================================================
  // 6. MANAJEMEN PROSES, SERVIS, & POWER STATE SISTEM
  // =========================================================================
  {
    id: 'proc-fuser-wmic-kill',
    category: 'process_service_power',
    description: 'fuser -k or wmic process terminate/delete',
    pattern: /\b(?:fuser\b[^;|&]*\s-k\b|wmic\s+process\b[^;|&]*(?:\bcall\s+terminate\b|\bdelete\b))/i,
  },
  {
    id: 'proc-init-systemctl-power',
    category: 'process_service_power',
    description: 'System power state change (init 0/6, systemctl poweroff/reboot/halt/suspend/hibernate)',
    pattern: /\b(?:init\s+[06]\b|systemctl\s+(?:poweroff|reboot|halt|suspend|hibernate)\b)/i,
  },
  {
    id: 'proc-service-control',
    category: 'process_service_power',
    description: 'System service stop/disable/delete (systemctl/service/rc-service/launchctl/sc/net stop/Set-Service)',
    pattern: /\b(?:systemctl\s+(?:stop|disable|mask|kill)|(?:rc-)?service\s+\S+\s+stop|launchctl\s+(?:unload|bootout|remove)|sc(?:\.exe)?\s+(?:stop|delete|config)|net\s+stop|Set-Service\b[^;|&]*-StartupType\s+Disabled)\b/i,
  },
  {
    id: 'proc-fork-bomb-exhaustion',
    category: 'process_service_power',
    description: 'Fork bomb or disk/CPU exhaustion pattern',
    pattern: /(?::\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|%0\s*\|\s*%0|\bwhile\s*\(\s*\$true\s*\)\s*\{[^}]*Start-Process\b|\byes\s*>|\bcat\s+\/dev\/zero\s*>)/i,
  },

  // =========================================================================
  // 7. CONTAINER, VIRTUALISASI, & ORKESTRASI (DOCKER, K8S, WSL)
  // =========================================================================
  {
    id: 'container-docker-prune-rm',
    category: 'container_virtualization',
    description: 'Docker/Podman state, volume, image, or force removal',
    pattern: /\b(?:docker|podman|nerdctl)\b[^;|&]*(?:\b(?:system|volume|container|image|network|builder)\s+prune\b|\bvolume\s+rm\b|\brmi?\b[^;|&]*\s-[a-z]*f\b)/i,
  },
  {
    id: 'container-compose-down-rm',
    category: 'container_virtualization',
    description: 'Docker Compose destructive down/rm with volumes or images',
    pattern: /\bdocker(?:[\s-]+compose)\b[^;|&]*(?:\bdown\b[^;|&]*(?:\s-v\b|\s--volumes\b|\s--rmi\s+all\b)|\brm\b[^;|&]*(?:\s-[a-z]*[fv]|\s--force\b))/i,
  },
  {
    id: 'container-escape-flags',
    category: 'container_virtualization',
    description: 'Container host escape / privileged mount flags',
    pattern: /\b(?:docker|podman|nerdctl)\b[^;|&]*(?:--privileged\b|-v\s+['"]?(?:\/:\/|[A-Za-z]:\\:\/|\/var\/run\/docker\.sock:)|--(?:pid|network|ipc|uts)=host\b|--cap-add=(?:ALL|SYS_ADMIN)\b|--security-opt\s+seccomp=unconfined\b)/i,
  },
  {
    id: 'k8s-helm-destructive',
    category: 'container_virtualization',
    description: 'Kubernetes kubectl delete/drain/cordon/taint/replace --force/rollout undo or Helm uninstall/delete/rollback',
    pattern: /\b(?:kubectl\s+(?:delete|drain|cordon|taint|rollout\s+undo|replace\b[^;|&]*--force)|helm\s+(?:uninstall|delete|rollback))\b/i,
  },
  {
    id: 'vm-wsl-vagrant-virsh',
    category: 'container_virtualization',
    description: 'WSL unregister/shutdown/terminate, Vagrant destroy/halt/box remove, VBoxManage/virsh destructive ops',
    pattern: /\b(?:wsl(?:\.exe)?\b[^;|&]*--(?:unregister|shutdown|terminate|import-in-place)\b|vagrant\s+(?:destroy|halt|box\s+remove)\b|VBoxManage\s+unregistervm\b[^;|&]*--delete\b|virsh\s+(?:destroy|undefine)\b)/i,
  },

  // =========================================================================
  // 8. CLOUD INFRASTRUCTURE, IaC, & DEPLOYMENT CLIs
  // =========================================================================
  {
    id: 'cloud-iac',
    category: 'cloud_iac_deploy',
    description: 'Destructive IaC command (terraform/tofu/pulumi/cdk/serverless/sls/sst)',
    pattern: /\b(?:(?:terraform|tofu)\s+(?:destroy\b|apply\b[^;|&]*(?:-destroy\b|-auto-approve\b|-replace=)|state\s+(?:rm\b|push\b[^;|&]*-force\b)|force-unlock\b|taint\b)|pulumi\s+(?:destroy\b|up\b[^;|&]*(?:--yes\b|-y\b)|state\s+delete\b|stack\s+rm\b)|cdk\s+destroy\b|(?:serverless|sls|sst)\s+remove\b)/i,
  },
  {
    id: 'cloud-aws',
    category: 'cloud_iac_deploy',
    description: 'Destructive AWS CLI operation',
    pattern: /\baws\s+(?:s3\s+(?:rm\b|rb\b|sync\b[^;|&]*--delete\b)|ec2\s+(?:terminate-instances|delete-(?:volume|snapshot|vpc|security-group))\b|rds\s+delete-db-(?:instance|cluster)\b|dynamodb\s+delete-table\b|cloudformation\s+delete-stack\b|iam\s+delete-\S+|kms\s+schedule-key-deletion\b|route53\s+change-resource-record-sets\b|(?:ecs|eks)\s+delete-cluster\b|lambda\s+delete-function\b)/i,
  },
  {
    id: 'cloud-gcp',
    category: 'cloud_iac_deploy',
    description: 'Destructive GCP CLI operation (gcloud / gsutil / bq)',
    pattern: /\b(?:gcloud\s+(?:(?:projects|compute\s+(?:instances|disks)|sql\s+instances|container\s+clusters|run\s+services|functions|iam\s+service-accounts|storage\s+buckets)\s+delete\b|storage\s+rm\b)|gsutil\s+(?:-m\s+)?(?:rm|rb)\b|bq\s+rm\b)/i,
  },
  {
    id: 'cloud-azure',
    category: 'cloud_iac_deploy',
    description: 'Destructive Azure CLI operation (az)',
    pattern: /\baz\s+(?:(?:group|resource|vm|disk|storage\s+(?:account|container)|sql\s+(?:db|server)|aks|keyvault)\s+delete\b|storage\s+blob\s+delete-batch\b|keyvault\s+purge\b)/i,
  },
  {
    id: 'cloud-paas-baas',
    category: 'cloud_iac_deploy',
    description: 'Destructive PaaS/BaaS CLI operation (Supabase/Vercel/Wrangler/Fly/Firebase/Heroku/Netlify/Railway)',
    pattern: /\b(?:supabase\s+(?:db\s+reset|(?:projects|functions)\s+delete|secrets\s+unset)|vercel\s+(?:rm|remove|(?:env|domains|certs)\s+rm|--prod)|wrangler\s+(?:delete|d1\s+(?:delete|execute\b[^;|&]*--remote)|r2\s+(?:bucket|object)\s+delete|kv:(?:namespace|key)\s+delete|secret\s+delete)|fly(?:ctl)?\s+(?:(?:apps|volumes|machine)\s+destroy|destroy|postgres\s+detach)|firebase\s+(?:firestore:delete|database:remove|hosting:disable|functions:delete)|heroku\s+(?:apps:destroy|pg:reset|addons:destroy)|netlify\s+(?:sites:delete|env:unset)|railway\s+(?:delete|down))\b/i,
  },

  // =========================================================================
  // 9. NETWORK, REMOTE EXECUTION, & DATA EXFILTRATION
  // =========================================================================
  {
    id: 'net-pipe-to-shell',
    category: 'network_rce_exfil',
    description: 'Remote download piped to shell or interpreter (curl/wget/fetch | sh/bash/python/node)',
    pattern: /\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python3?|node|pwsh|powershell)\b/i,
  },
  {
    id: 'net-ps-iex-download',
    category: 'network_rce_exfil',
    description: 'PowerShell Invoke-Expression / iex remote execution',
    pattern: /(?:\b(?:Invoke-Expression|iex)\b[^;|&]*(?:\b(?:Invoke-WebRequest|iwr|curl|wget|Invoke-RestMethod|irm|DownloadString|WebClient|Start-BitsTransfer)\b|https?:\/\/)|(?:\b(?:Invoke-WebRequest|iwr|curl|wget|Invoke-RestMethod|irm|DownloadString|WebClient)\b)[^|]*\|\s*(?:Invoke-Expression|iex)\b)/i,
  },
  {
    id: 'net-reverse-shell-socket',
    category: 'network_rce_exfil',
    description: 'Reverse shell or raw socket / pseudo-device (/dev/tcp, /dev/udp, nc -e/-c, ncat)',
    pattern: /(?:\b(?:nc|ncat)\b[^;|&]*(?:\s-[ec]\b|\s--sh-exec\b)|\/dev\/(?:tcp|udp)\/)/i,
  },
  {
    id: 'net-tunneling-ssh',
    category: 'network_rce_exfil',
    description: 'SSH tunnel (-R/-L/-D), cloudflared tunnel, tailscale funnel, or remote rsync',
    pattern: /\b(?:ssh\b[^;|&]*\s-[RLD]\b|cloudflared\s+tunnel\b|tailscale\s+funnel\b|rsync\b[^;|&]*\s[^\s;|&/]+@[^\s;|&:]+:)/i,
  },
  {
    id: 'net-exfil-upload',
    category: 'network_rce_exfil',
    description: 'File/credential upload or DNS/ICMP exfiltration via curl/iwr/irm/dig/nslookup/ping',
    pattern: /(?:\bcurl\b[^;|&]*(?:\s(?:-d|--data(?:-binary|-urlencode)?)\s+['"]?@|\s-F\s+['"]?[^=\s]+=@|\s(?:-T|--upload-file)\s)|\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^;|&]*(?:-InFile\b|-Body\s*\(\s*Get-Content\b)|\b(?:nslookup|dig|ping)\b[^;|&]*(?:\$\(|`))/i,
  },
  {
    id: 'net-firewall-routing',
    category: 'network_rce_exfil',
    description: 'Firewall or routing manipulation (iptables/nft/ufw/ifconfig/ip route/netsh/route)',
    pattern: /\b(?:iptables\b[^;|&]*\s-(?:F|X|P\s+ACCEPT)\b|nft\s+flush\s+ruleset\b|ufw\s+(?:disable|reset)\b|ifconfig\b[^;|&]*\sdown\b|ip\s+(?:link\s+set\b[^;|&]*\sdown\b|route\s+(?:flush|del)\b)|netsh\s+(?:advfirewall\b[^;|&]*(?:\bstate\s+off\b|\breset\b)|firewall\b)|Set-NetFirewallProfile\b[^;|&]*-Enabled\s+False\b|route\s+(?:delete\b|-f\b))/i,
  },

  // =========================================================================
  // 10. PACKAGE MANAGERS & BUILD TOOLS (SUPPLY CHAIN & PUBLIKASI)
  // =========================================================================
  {
    id: 'pkg-publish',
    category: 'package_supply_chain',
    description: 'Package publication or public GitHub repo/release/gist creation',
    pattern: /\b(?:(?:npm|pnpm|bun|cargo|poetry|flit|hatch|gradle)\s+publish\b|yarn\s+(?:npm\s+)?publish\b|twine\s+upload\b|gem\s+push\b|dotnet\s+nuget\s+push\b|mvn\s+deploy\b|composer\s+(?:publish|archive)\b|gh\s+(?:(?:repo|gist)\s+create\b[^;|&]*--public\b|release\s+create\b))/i,
  },
  {
    id: 'pkg-unpublish-registry-admin',
    category: 'package_supply_chain',
    description: 'Registry unpublish / yank / token / access / owner mutation',
    pattern: /\b(?:npm\s+(?:unpublish|deprecate|access|owner|token)\b|(?:cargo|gem)\s+yank\b|dotnet\s+nuget\s+delete\b)/i,
  },
  {
    id: 'pkg-unconfirmed-remote-exec',
    category: 'package_supply_chain',
    description: 'Unconfirmed remote package execution (npx -y, dlx, pipx run, go run @latest, deno run -A https)',
    pattern: /\b(?:npx\b[^;|&]*(?:\s-y\b|\s--yes\b)|(?:pnpm|yarn)\s+dlx\b|pipx\s+run\b|go\s+run\s+\S+@latest\b|deno\s+run\b[^;|&]*\s-A\b[^;|&]*https?:\/\/)/i,
  },
  {
    id: 'pkg-global-mutation-cache-purge',
    category: 'package_supply_chain',
    description: 'Global package install/uninstall or store/cache purge',
    pattern: /\b(?:npm\s+(?:(?:install|i|uninstall)\b[^;|&]*(?:\s-g\b|\s--global\b)|cache\s+clean\b[^;|&]*--force\b)|pnpm\s+(?:(?:add|remove)\b[^;|&]*(?:\s-g\b|\s--global\b)|store\s+prune\b)|yarn\s+(?:global\b|cache\s+clean\b[^;|&]*--all\b)|pip3?\s+(?:install\b[^;|&]*--break-system-packages\b|uninstall\b[^;|&]*\s-y\b|cache\s+purge\b)|go\s+clean\b[^;|&]*-modcache\b|cargo\s+cache\b[^;|&]*\s-a\b)/i,
  },

  // =========================================================================
  // 11. VEKTOR BYPASS, OBFUSKASI, & EKSEKUSI INTERPRETER
  // =========================================================================
  // Note: Inline interpreter execution (`python -c`, `node -e`, `ruby -e`, etc.)
  // is evaluated via the dedicated Two-Stage checker `inspectInlineInterpreter`
  // below so read-only/parse snippets pass without a popup.
  {
    id: 'bypass-encoded-obfuscated',
    category: 'bypass_obfuscation_path',
    description: 'Encoded/obfuscated execution (PowerShell -EncodedCommand, base64/xxd/openssl/printf | sh, dynamic call operator)',
    pattern: /(?:\b(?:powershell|pwsh)\b[^;|&]*\s-(?:EncodedCommand|enc|ec|e)\s+[A-Za-z0-9+/=]{8,}|\[Convert\]::FromBase64String\b|\b(?:base64\b[^|]*(?:-d|--decode)|xxd\b[^|]*-r\b|openssl\s+enc\b[^|]*-d\b|printf\b[^|]*\\x[0-9a-f]{2})[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|pwsh|powershell)\b|&\s*\(\s*['"][^'"]+['"]\s*\+\s*['"][^'"]+['"]\s*\)|\$env:ComSpec\b)/i,
  },
  {
    id: 'bypass-heredoc-interpreter',
    category: 'bypass_obfuscation_path',
    description: 'Here-doc / Here-string fed directly to shell or interpreter',
    pattern: /\b(?:sh|bash|zsh|dash|ksh|fish|python3?|py|node|bun|deno|ruby|perl|php|pwsh|powershell)\b[^;\r\n]*<<-?\s*['"]?\w+['"]?/i,
  },
  {
    id: 'bypass-cargo-config-exec',
    category: 'bypass_obfuscation_path',
    description: 'Cargo --config execution override (rustc-wrapper / rustc / linker / runner)',
    pattern: /\bcargo\b[^;|&]*\s--config(?:=|\s)[^;|&]*(?:rustc-wrapper|rustc-workspace-wrapper|build\.rustc\b|\.linker\b|\.runner\b)/i,
  },
  {
    id: 'bypass-pkg-script-shell',
    category: 'bypass_obfuscation_path',
    description: 'Package manager --script-shell override',
    pattern: /\b(?:npm|pnpm|yarn)\b[^;|&]*\s--script-shell(?:=|\s)/i,
  },
];

// ===========================================================================
// Two-Stage Inline Interpreter Payload Detectors (Stage 2)
// ===========================================================================

const PYTHON_DANGEROUS_PAYLOAD_RE =
  /(?:\bshutil\s*\.\s*(?:rmtree|move|copy\w*)\b|\bos\s*\.\s*(?:remove|unlink|rmdir|removedirs|rename|replace|chmod|chown|truncate|symlink|system|popen|spawn\w*|exec\w*)\b|\.(?:unlink|rmdir|write_text|write_bytes|replace)\s*\(|\b(?:ctypes|winreg)\b|\bpty\s*\.|__import__\s*\(\s*['"]os['"]\s*\)\s*\.\s*(?:system|popen|remove|unlink|rmdir|rename|replace)|\burllib\s*\.\s*request\b|\bhttp\s*\.\s*client\b|\bsocket\s*\.|\b(?:ftplib|smtplib)\b|\brequests\s*\.\s*(?:post|put|delete)\b|\bhttpx\s*\.)/;

/**
 * Inspects Python `subprocess.*(...)` calls:
 * - Safe local invocations like `subprocess.run([sys.executable, 'tools_port/member_audit.py', ...])`
 *   pass without a popup.
 * - Triggers approval when `shell=True` is set OR when the invoked command list/string
 *   contains a dangerous command or shell binary (`sh`, `bash`, `cmd`, `powershell`, `rm`, etc.).
 */
function pythonHasDangerousSubprocess(
  payload: string,
  workspaceRoot: string | undefined,
  initialCwd: string | undefined,
  depth: number,
): boolean {
  if (!/\bsubprocess\b/.test(payload)) return false;
  if (/\bshell\s*=\s*True\b/.test(payload)) return true;

  const callRe = /\bsubprocess\s*\.\s*(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(payload)) !== null) {
    const fnName = match[0];
    if (/get(?:status)?output/.test(fnName)) return true;
    const argsStart = match.index + match[0].length;
    let depthParen = 1;
    let quote: '"' | "'" | null = null;
    let i = argsStart;
    while (i < payload.length && depthParen > 0) {
      const ch = payload[i];
      if (quote) {
        if (ch === '\\' && i + 1 < payload.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depthParen += 1;
      } else if (ch === ')') {
        depthParen -= 1;
      }
      i += 1;
    }
    const callBody = payload.slice(argsStart, depthParen === 0 ? i - 1 : i);
    // Extract string literals inside the subprocess call and inspect as a shell command
    const literals: string[] = [];
    const strRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
    let sm: RegExpExecArray | null;
    while ((sm = strRe.exec(callBody)) !== null) {
      literals.push(sm[1] ?? sm[2] ?? '');
    }
    if (literals.length === 0) continue;
    const firstBin = deobfuscateBinaryToken(literals[0]);
    if (SUBSHELL_BINARIES.has(firstBin) || DANGEROUS_BINARIES[firstBin]) return true;
    const reconstructed = literals.join(' ');
    if (detectDangerousCommandInternal(reconstructed, workspaceRoot, initialCwd, depth + 1)) {
      return true;
    }
  }
  return false;
}

const PYTHON_WRITE_MODE_LITERAL_RE =
  /^(?:[wax][bt+]*|r\+[bt]?|[bt][wax]\+?|[bt]r\+)$/i;

const NODE_DANGEROUS_PAYLOAD_RE =
  /(?:\b(?:rmSync|rmdirSync|unlinkSync|writeFileSync|appendFileSync|truncateSync|renameSync|chmodSync|chownSync|cpSync|copyFileSync|createWriteStream|child_process|execSync|spawnSync|execFileSync)\b|(?:\bfs(?:\s*\.\s*promises)?|\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)(?:\s*\.\s*promises)?)\s*\.\s*(?:rm|unlink|rmdir|writeFile|appendFile|truncate|rename)\b|\bDeno\s*\.\s*(?:remove|writeTextFile|writeFile|Command)\b|\bBun\s*\.\s*(?:write|spawn)\b|\b(?:exec|spawn|fork)\s*\(|(?:\bhttps?|\brequire\s*\(\s*['"](?:node:)?https?['"]\s*\))\s*\.\s*request\b|(?:\bnet|\brequire\s*\(\s*['"](?:node:)?net['"]\s*\))\s*\.\s*connect\b|\bdgram\b|\bfetch\s*\([\s\S]*?\bmethod\s*:\s*['"`](?:POST|PUT|DELETE)['"`])/;

const OTHER_INTERPRETER_DANGEROUS_PAYLOAD_RE =
  /(?:\b(?:FileUtils\s*\.\s*rm\w*|File\s*\.\s*(?:delete|unlink)|rmtree|file_put_contents|shell_exec|passthru|proc_open|popen|os\s*\.\s*execute|io\s*\.\s*popen)\b|\b(?:unlink|rmdir|system|exec)\s*\()/;

/**
 * Inspects Python `open(...)` calls in an inline payload and returns true ONLY
 * when a write/append/create/read-write mode (`'w'`, `'a'`, `'x'`, `'wb'`, `'ab'`,
 * `'r+'`, `'w+'`, etc.) is passed as a mode argument. Pure read calls such as
 * `open(path)`, `open(path, encoding='utf-8')`, or `open(path, 'r')` return false.
 */
function pythonHasWriteOpen(payload: string): boolean {
  const openRe = /\bopen\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(payload)) !== null) {
    const argsStart = match.index + match[0].length;
    let depth = 1;
    let quote: '"' | "'" | null = null;
    let i = argsStart;
    while (i < payload.length && depth > 0) {
      const ch = payload[i];
      if (quote) {
        if (ch === '\\' && i + 1 < payload.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }
    const argsText = payload.slice(argsStart, depth === 0 ? i - 1 : i);
    // Split top-level arguments inside open(...)
    const args: string[] = [];
    let cur = '';
    let argDepth = 0;
    let argQuote: '"' | "'" | null = null;
    for (let j = 0; j < argsText.length; j += 1) {
      const ch = argsText[j];
      if (argQuote) {
        if (ch === '\\' && j + 1 < argsText.length) {
          cur += ch + argsText[j + 1];
          j += 1;
          continue;
        }
        if (ch === argQuote) argQuote = null;
        cur += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        argQuote = ch;
        cur += ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        argDepth += 1;
        cur += ch;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        argDepth = Math.max(0, argDepth - 1);
        cur += ch;
        continue;
      }
      if (ch === ',' && argDepth === 0) {
        args.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) args.push(cur.trim());

    // Check 2nd positional argument (if not keyword) or explicit `mode=...` keyword argument
    for (let a = 1; a < args.length; a += 1) {
      const arg = args[a];
      const kwMatch = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
      let modeExpr: string | null = null;
      if (kwMatch) {
        if (kwMatch[1] === 'mode') modeExpr = kwMatch[2].trim();
      } else if (a === 1) {
        modeExpr = arg;
      }
      if (!modeExpr) continue;
      const litMatch = modeExpr.match(/^(?:[rRuU])?(?:'([^']*)'|"([^"]*)")$/);
      const literal = litMatch ? (litMatch[1] ?? litMatch[2] ?? '') : null;
      if (literal !== null && PYTHON_WRITE_MODE_LITERAL_RE.test(literal.trim())) {
        return true;
      }
    }
  }
  return false;
}

type InlineInterpreterKind = 'python' | 'node' | 'other' | 'awk';

function classifyInlineInterpreter(bin: string): InlineInterpreterKind | null {
  if (bin === 'py' || /^python3?(?:\.\d+)*$/.test(bin)) return 'python';
  if (bin === 'node' || bin === 'bun' || bin === 'deno' || bin === 'tsx' || bin === 'ts-node') return 'node';
  if (bin === 'ruby' || bin === 'perl' || bin === 'php' || bin === 'lua') return 'other';
  if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') return 'awk';
  return null;
}

function extractInlineInterpreterPayloads(bin: string, kind: InlineInterpreterKind, tokens: string[], startIdx: number): string[] {
  const payloads: string[] = [];

  if (kind === 'awk') {
    for (let i = startIdx + 1; i < tokens.length; i += 1) {
      const clean = stripOuterQuotes(tokens[i]);
      if (clean === '--') {
        if (i + 1 < tokens.length) payloads.push(stripOuterQuotes(tokens[i + 1]));
        break;
      }
      if (clean.startsWith('-')) {
        if (/^-(?:F|v|f)$/.test(clean)) i += 1;
        continue;
      }
      payloads.push(clean);
      break;
    }
    return payloads;
  }

  for (let i = startIdx + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const clean = stripOuterQuotes(raw);

    if (kind === 'python') {
      if (clean === '-c' && i + 1 < tokens.length) {
        payloads.push(stripOuterQuotes(tokens[i + 1]));
        break;
      }
      if (clean.startsWith('-c') && clean.length > 2) {
        payloads.push(clean.slice(2));
        break;
      }
      if (clean === '--') break;
      if (!clean.startsWith('-')) break;
      continue;
    }

    if (kind === 'node') {
      if ((bin === 'bun' || bin === 'deno') && clean === 'eval' && i + 1 < tokens.length) {
        let j = i + 1;
        while (j < tokens.length && stripOuterQuotes(tokens[j]).startsWith('-')) j += 1;
        if (j < tokens.length) payloads.push(stripOuterQuotes(tokens[j]));
        break;
      }
      if (/^(?:-(?:e|p|pe|ep)|--(?:eval|print))$/.test(clean) && i + 1 < tokens.length) {
        payloads.push(stripOuterQuotes(tokens[i + 1]));
        i += 1;
        continue;
      }
      const eqMatch = clean.match(/^--(?:eval|print)=(.+)$/);
      if (eqMatch) {
        payloads.push(stripOuterQuotes(eqMatch[1]));
        continue;
      }
      if (clean === '--') break;
      // Skip value-bearing Node/TSX flags before the script/eval (`-r mod`, `--import mod`, `--loader mod`, `-C cond`)
      if (/^(?:-r|--require|--import|--loader|--conditions|-C|--tsconfig)$/.test(clean)) {
        i += 1;
        continue;
      }
      if (!clean.startsWith('-')) break;
      continue;
    }

    if (kind === 'other') {
      const isFlag =
        (bin === 'php' && clean === '-r') ||
        ((bin === 'ruby' || bin === 'lua') && clean === '-e') ||
        (bin === 'perl' && /^-[a-zA-Z]*[eE]$/.test(clean));
      if (isFlag && i + 1 < tokens.length) {
        payloads.push(stripOuterQuotes(tokens[i + 1]));
        i += 1;
        continue;
      }
      if (clean === '--') break;
      if (/^(?:-I|-d|-c|-l)$/.test(clean)) {
        i += 1;
        continue;
      }
      if (!clean.startsWith('-')) break;
    }
  }

  return payloads;
}

/**
 * Two-Stage inline interpreter verification:
 * Stage 1: Detect interpreter binary + inline code execution flag (`-c`, `-e`, `--eval`, `-p`, `-r`, `eval`).
 * Stage 2: Inspect the extracted code payload — safe read/parse operations pass without a popup;
 *          only destructive/network/subprocess/write payloads trigger user verification.
 */
function inspectInlineInterpreter(
  bin: string,
  tokens: string[],
  startIdx: number,
  workspaceRoot: string | undefined,
  initialCwd: string | undefined,
  depth: number,
): DangerousCommandMatch | null {
  const kind = classifyInlineInterpreter(bin);
  if (!kind) return null;

  const payloads = extractInlineInterpreterPayloads(bin, kind, tokens, startIdx);
  if (payloads.length === 0) return null;

  const combined = payloads.join('\n');

  if (kind === 'python') {
    const m = combined.match(PYTHON_DANGEROUS_PAYLOAD_RE);
    if (m) {
      return {
        id: 'bypass-inline-interpreter',
        category: 'bypass_obfuscation_path',
        description: `Dangerous Python inline operation (${m[0].trim()})`,
        matched: m[0].trim(),
      };
    }
    if (pythonHasWriteOpen(combined)) {
      return {
        id: 'bypass-inline-interpreter',
        category: 'bypass_obfuscation_path',
        description: 'Dangerous Python inline open() with write/append mode',
        matched: 'open(..., write-mode)',
      };
    }
    if (pythonHasDangerousSubprocess(combined, workspaceRoot, initialCwd, depth)) {
      return {
        id: 'bypass-inline-interpreter',
        category: 'bypass_obfuscation_path',
        description: 'Dangerous Python inline subprocess execution',
        matched: 'subprocess',
      };
    }
    return null;
  }

  if (kind === 'node') {
    const m = combined.match(NODE_DANGEROUS_PAYLOAD_RE);
    if (m) {
      return {
        id: 'bypass-inline-interpreter',
        category: 'bypass_obfuscation_path',
        description: `Dangerous Node/JS inline operation (${m[0].trim()})`,
        matched: m[0].trim(),
      };
    }
    return null;
  }

  if (kind === 'awk') {
    const m = combined.match(/\bsystem\s*\(/);
    if (m) {
      return {
        id: 'bypass-inline-interpreter',
        category: 'bypass_obfuscation_path',
        description: 'Dangerous awk inline system() execution',
        matched: m[0].trim(),
      };
    }
    return null;
  }

  const m = combined.match(OTHER_INTERPRETER_DANGEROUS_PAYLOAD_RE);
  if (m) {
    return {
      id: 'bypass-inline-interpreter',
      category: 'bypass_obfuscation_path',
      description: `Dangerous ${bin} inline operation (${m[0].trim()})`,
      matched: m[0].trim(),
    };
  }
  return null;
}

const PREFIX_WRAPPERS = new Set([
  'env',
  'command',
  'builtin',
  'exec',
  'eval',
  'nohup',
  'nice',
  'ionice',
  'stdbuf',
  'setsid',
  'unshare',
  'chrt',
  'taskset',
  'time',
  'watch',
  'strace',
  'cross-env',
  'dotenv',
]);

const PREFIX_WITH_POSITIONAL_ARG = new Set(['timeout', 'nice', 'chrt', 'taskset']);
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, RegExp>> = {
  timeout: /^-(?:k|s|--kill-after|--signal)$/,
  watch: /^-(?:n|d|--interval)$/,
  nice: /^-(?:n|--adjustment)$/,
  env: /^-(?:u|C|S|--unset|--chdir|--split-string)$/,
  stdbuf: /^-(?:i|o|e)$/,
  ionice: /^-(?:c|n|p)$/,
  taskset: /^-(?:c|p)$/,
  strace: /^-(?:e|o|p|s|u)$/,
  dotenv: /^-(?:e|v|c|p)$/,
};
const SUBSHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh', 'wsl']);

function stripOuterQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

/**
 * Unquote quote-split obfuscation like `r'm'`, `r"m"`, `\rm`, `/bin/rm` to reveal
 * the actual command binary name.
 */
function deobfuscateBinaryToken(token: string): string {
  let cleaned = token.trim();
  // Strip bash/posix single/double quote splits inside a token (e.g. r'm' -> rm)
  cleaned = cleaned.replace(/['"]/g, '');
  // Strip leading backslash escape (e.g. \rm -> rm)
  cleaned = cleaned.replace(/^\\+/, '');
  const base = cleaned.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
}

function tokenizeSegment(segment: string): string[] {
  return segment.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) ?? [];
}

function splitShellSegments(commandLine: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < commandLine.length) {
        cur += ch + commandLine[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = commandLine.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? commandLine[i - 1] : '';
      const next = i + 1 < commandLine.length ? commandLine[i + 1] : '';
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Extract embedded command substitutions `$(...)`, backticks `` `...` ``,
 * process substitutions `<(...)` / `>(...)`, and PowerShell scriptblocks `{ ... }`
 * used with Invoke-Command / icm / Start-Job / ForEach-Object / %.
 */
function extractEmbeddedPayloads(commandLine: string): string[] {
  const payloads: string[] = [];

  // $(...), <(...), >(...)
  for (let i = 0; i < commandLine.length - 1; i += 1) {
    const ch = commandLine[i];
    if ((ch === '$' || ch === '<' || ch === '>') && commandLine[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < commandLine.length && depth > 0) {
        if (commandLine[j] === '(') depth += 1;
        else if (commandLine[j] === ')') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = commandLine.slice(i + 2, j - 1).trim();
        if (inner) payloads.push(inner);
      }
    }
  }

  // Backticks `...` outside single-quoted shell strings (single quotes disable shell expansion,
  // and JS template literals inside `node -e '...'` must not be misparsed as shell commands)
  let inSingle = false;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (ch === '\\' && !inSingle && i + 1 < commandLine.length) {
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '`' && !inSingle) {
      const end = commandLine.indexOf('`', i + 1);
      if (end > i + 1) {
        const inner = commandLine.slice(i + 1, end).trim();
        if (inner) payloads.push(inner);
        i = end;
      }
    }
  }

  // PowerShell scriptblocks in Invoke-Command / icm / Start-Job / ForEach-Object / %
  let m: RegExpExecArray | null;
  if (/\b(?:Invoke-Command|icm|Start-Job|ForEach-Object)\b|(?:^|\|\s*)%\s*\{/i.test(commandLine)) {
    const blockRe = /\{([^{}]+)\}/g;
    while ((m = blockRe.exec(commandLine)) !== null) {
      if (m[1]?.trim()) payloads.push(m[1].trim());
    }
  }

  return payloads;
}

function inspectSegment(
  segment: string,
  workspaceRoot: string | undefined,
  initialCwd: string | undefined,
  depth: number,
): DangerousCommandMatch | null {
  if (!segment.trim() || depth > 5) return null;

  // 1. Pattern rules on the segment
  for (const rule of DANGEROUS_COMMAND_RULES) {
    const m = segment.match(rule.pattern);
    if (m) {
      return {
        id: rule.id,
        category: rule.category,
        description: rule.description,
        matched: m[0].trim(),
      };
    }
  }

  // 2. Tokenize & unwrap prefixes/wrappers/subshells
  const tokens = tokenizeSegment(segment);
  if (tokens.length === 0) return null;

  let idx = 0;
  // Handle PowerShell call operator `&` or dot-sourcing `.`
  if ((tokens[0] === '&' || tokens[0] === '.') && tokens.length > 1) {
    idx = 1;
  }

  while (idx < tokens.length) {
    const clean = stripOuterQuotes(tokens[idx]);
    // Env assignment prefix `FOO=bar cmd`
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(clean)) {
      idx += 1;
      continue;
    }
    const base = deobfuscateBinaryToken(tokens[idx]);

    // `npm exec -- <cmd>` / `pnpm exec <cmd>`
    if ((base === 'npm' || base === 'pnpm') && idx + 1 < tokens.length && stripOuterQuotes(tokens[idx + 1]).toLowerCase() === 'exec') {
      idx += 2;
      if (idx < tokens.length && stripOuterQuotes(tokens[idx]) === '--') idx += 1;
      continue;
    }

    // `xargs` / `parallel`: skip wrapper and its flags to inspect target command
    if (base === 'xargs' || base === 'parallel') {
      idx += 1;
      while (idx < tokens.length) {
        const flag = stripOuterQuotes(tokens[idx]);
        if (!flag.startsWith('-')) break;
        idx += 1;
        // Flags that consume a separate argument (e.g. -I {}, -n 1, -P 4, -d \n)
        if (/^-(?:I|L|n|P|s|d|E|a|J)$/.test(flag) && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }

    // Standard prefix utilities (`env`, `timeout 10`, `nohup`, `nice`, `time`, `watch`, `cross-env`, `dotenv --`, etc.)
    // Wrappers are NEVER flagged blindly; we strip them and inspect the wrapped target command.
    if (PREFIX_WRAPPERS.has(base) || PREFIX_WITH_POSITIONAL_ARG.has(base)) {
      const valueFlagRe = WRAPPER_VALUE_FLAGS[base];
      idx += 1;
      // Skip wrapper flags (and their values), env assignments, optional duration/priority, and `--`
      while (idx < tokens.length) {
        const t = stripOuterQuotes(tokens[idx]);
        if (t === '--') {
          idx += 1;
          break;
        }
        if (valueFlagRe && valueFlagRe.test(t)) {
          idx += 2;
          continue;
        }
        if (t.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx += 1;
          continue;
        }
        if (PREFIX_WITH_POSITIONAL_ARG.has(base) && /^(?:\d+(?:\.\d+)?[smhd]?|0x[0-9a-f]+)$/i.test(t)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    break;
  }

  if (idx >= tokens.length) return null;

  const unwrappedSegment = tokens.slice(idx).join(' ');
  if (idx > 0) {
    // Re-check pattern rules against the unwrapped command
    for (const rule of DANGEROUS_COMMAND_RULES) {
      const m = unwrappedSegment.match(rule.pattern);
      if (m) {
        return {
          id: rule.id,
          category: rule.category,
          description: rule.description,
          matched: m[0].trim(),
        };
      }
    }
  }

  const bin = deobfuscateBinaryToken(tokens[idx]);

  // 3. Direct dangerous binary check (handles quote-splitting like `r'm'`, `\rm`, `/bin/rm`)
  const binaryEntry = DANGEROUS_BINARIES[bin];
  if (binaryEntry) {
    return {
      id: `bin-${bin}`,
      category: binaryEntry.category,
      description: binaryEntry.description,
      matched: tokens[idx],
    };
  }

  // 4. Two-Stage inline interpreter check (`python -c`, `node -e`, `ruby -e`, `perl -e`, `php -r`, `lua -e`, `awk`)
  const inlineMatch = inspectInlineInterpreter(bin, tokens, idx, workspaceRoot, initialCwd, depth);
  if (inlineMatch) return inlineMatch;

  // 5. Subshell unwrapping (`sh -c`, `bash -c`, `cmd /c`, `powershell -Command`, `wsl -e`, etc.)
  // Never flagged blindly; only flagged if the inner payload violates a rule or path tracker.
  if (SUBSHELL_BINARIES.has(bin)) {
    const payloadFlagIdx = tokens.findIndex(
      (t, i) => i > idx && /^(?:\/c|\/k|-c|-command|-e|--exec)$/i.test(stripOuterQuotes(t)),
    );
    if (payloadFlagIdx >= 0 && payloadFlagIdx + 1 < tokens.length) {
      const payload = tokens.slice(payloadFlagIdx + 1).map(stripOuterQuotes).join(' ');
      const innerMatch = detectDangerousCommandInternal(payload, workspaceRoot, initialCwd, depth + 1);
      if (innerMatch) return innerMatch;
    }
  }

  return null;
}

function detectDangerousCommandInternal(
  commandLine: string,
  workspaceRoot: string | undefined,
  initialCwd: string | undefined,
  depth: number,
): DangerousCommandMatch | null {
  if (!commandLine.trim() || depth > 5) return null;

  // 1. Check full-line rules (catches cross-pipe patterns like `curl ... | bash`, `base64 -d | sh`, fork bombs)
  const flat = commandLine.replace(/[\r\n]+/g, ' ');
  for (const rule of DANGEROUS_COMMAND_RULES) {
    const m = flat.match(rule.pattern);
    if (m) {
      return {
        id: rule.id,
        category: rule.category,
        description: rule.description,
        matched: m[0].trim(),
      };
    }
  }

  // 2. Check each shell segment separated by ; && || | & \n while advancing tracked CWD for nested subshells
  let segmentCwd = initialCwd ?? (workspaceRoot ? path.resolve(workspaceRoot) : undefined);
  for (const segment of splitShellSegments(commandLine)) {
    const segMatch = inspectSegment(segment, workspaceRoot, segmentCwd, depth);
    if (segMatch) return segMatch;
    if (segmentCwd) {
      segmentCwd = advanceCwdForSegment(segment, segmentCwd);
    }
  }

  // 3. Check embedded command substitutions $(...), `...`, <(...), >(...), and PowerShell scriptblocks
  for (const payload of extractEmbeddedPayloads(commandLine)) {
    const embeddedMatch = detectDangerousCommandInternal(payload, workspaceRoot, initialCwd, depth + 1);
    if (embeddedMatch) return embeddedMatch;
  }

  // 4. Stateful CWD & path tracker (tracks cd/pushd/popd/subshells and tool cwd)
  const pathViolation = trackAndCheckCommandPaths(commandLine, workspaceRoot, initialCwd);
  if (pathViolation) return pathViolation;

  return null;
}

/**
 * Inspects a shell command against the dangerous command list.
 * Returns match metadata when user verification is required, or `null` if safe for auto mode.
 */
export function detectDangerousCommand(
  commandLine: string,
  workspaceRoot?: string,
  initialCwd?: string,
): DangerousCommandMatch | null {
  return detectDangerousCommandInternal(commandLine, workspaceRoot, initialCwd, 0);
}

/**
 * Convenience boolean wrapper used by terminal execution guards.
 */
export function isDangerousShellCommand(
  commandLine: string,
  workspaceRoot?: string,
  initialCwd?: string,
): boolean {
  return detectDangerousCommand(commandLine, workspaceRoot, initialCwd) !== null;
}
