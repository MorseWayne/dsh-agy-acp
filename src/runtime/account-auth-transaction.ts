import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { withManagedDirectory } from './account-installation-id.ts'

/** Only explicit auth leaves may be replaced. Never move the managed HOME, settings tree or brain. */
export interface AuthLeaf { dir: string; name: 'antigravity-oauth-token' | 'settings.json' | 'acp-auth-state.json'; json?: unknown }

export function replaceAuthLeaves(root: string, leaves: AuthLeaf[], publish: () => void): void {
  function install(i: number): void {
    const leaf = leaves[i]
    if (!leaf) { publish(); return }
    const installed = withManagedDirectory(root, leaf.dir, leaf.json !== undefined, anchor => {
      const dst = path.join(anchor, leaf.name)
      const old = lstatSync(dst, { throwIfNoEntry:false })
      if (old && (!old.isFile() || old.nlink !== 1 || (process.getuid && old.uid !== process.getuid()))) throw new Error('隔离账号认证文件不安全')
      const backup = path.join(anchor, `.auth-old-${randomUUID()}`)
      const tmp = path.join(anchor, `.auth-new-${randomUUID()}`)
      let staged = false, backed = false, applied = false, rollbackFailed = false
      try {
        if (leaf.json !== undefined) {
          writeFileSync(tmp, JSON.stringify(leaf.json) + '\n', { flag:'wx', mode:0o600 }); staged = true
          if (old) { linkSync(dst, backup); backed = true }
          renameSync(tmp, dst); staged = false; applied = true
        } else if (old) { renameSync(dst, backup); backed = true; applied = true }
        // Keep every parent directory pinned until the metadata write and rollback have finished.
        install(i+1)
      } catch (error) {
        if (applied && backed) {
          try { renameSync(backup, dst); backed = false } catch (restoreError) { rollbackFailed = true; throw restoreError }
        }
        else if (applied) unlinkSync(dst)
        throw error
      } finally {
        // Once publish succeeds, housekeeping must not roll back just the outer
        // leaves. Keep a backup if restoration itself failed.
        if (staged) { try { unlinkSync(tmp) } catch { /* orphaned private staging file */ } }
        if (backed && !rollbackFailed) { try { unlinkSync(backup) } catch { /* private backup retained */ } }
      }
      return true
    })
    if (!installed) install(i+1) // absent directory for a deletion
  }
  install(0)
}
