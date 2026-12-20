import { useState } from 'react'
import { LogOut, Plus } from 'lucide-react'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { Button } from '@/components/ui/Button'
import { StatusDot } from '@/components/ui/Status'
import { useBotStore } from '@/store/botStore'
import { FoConnectForm } from './FoConnectForm'

/**
 * Settings → Fo: Fo bots connected through the official Wajo MCP server.
 * Adding a bot goes through the New bot flow; an existing bot's key can be
 * replaced here without recreating it.
 */
export function FoAccountsSettingsPanel() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const [rekeyAccountId, setRekeyAccountId] = useState<string | null>(null)

  const foBots = bots.filter((b) => b.platformId === 'fo')

  const handleAddBot = () => {
    setSettingsOpen(false)
    setAddBotOpen(true, 'fo')
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] leading-relaxed text-ink-secondary">
          {desktopCopy(
            'Fo 通过官方 MCP 服务连接（mcp.api.wajo.ai/fo）。API Key 加密保存在本机保险箱中。',
            'Fo connects through its official MCP server (mcp.api.wajo.ai/fo). The API key is stored encrypted in the local vault.'
          )}
        </p>
        <Button type="button" variant="primary" size="sm" onClick={handleAddBot}>
          <Plus className="size-3.5" aria-hidden />
          {desktopCopy('添加 Fo Bot', 'Add Fo bot')}
        </Button>
      </div>

      {foBots.length === 0 && (
        <p className="text-[12px] text-ink-muted">
          {desktopCopy('尚未连接 Fo Bot。', 'No Fo bot connected yet.')}
        </p>
      )}

      <ul className="divide-y divide-line">
        {foBots.map((bot) => {
          const account = bot.activeAccountId ? accounts[bot.activeAccountId] : undefined
          return (
            <li key={bot.id} className="flex flex-col gap-2 py-2.5">
              <div className="flex items-center gap-2">
                <StatusDot status={account?.status ?? 'offline'} />
                <button
                  type="button"
                  className="text-[13px] font-medium text-ink hover:underline"
                  onClick={() => selectBot(bot.id)}
                >
                  {bot.name}
                </button>
                <span className="text-[11.5px] text-ink-muted">{account?.handle || 'Fo · Wajo'}</span>
                <span className="ml-auto flex items-center gap-1.5">
                  {account && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setRekeyAccountId(rekeyAccountId === account.id ? null : account.id)}
                    >
                      {desktopCopy('更换 API Key', 'Replace API key')}
                    </Button>
                  )}
                  {account && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void signOutAccount(account.id)}
                    >
                      <LogOut className="size-3.5" aria-hidden />
                      {desktopCopy('断开连接', 'Disconnect')}
                    </Button>
                  )}
                </span>
              </div>
              {account && rekeyAccountId === account.id && (
                <FoConnectForm
                  accountId={account.id}
                  onConnected={() => {
                    setRekeyAccountId(null)
                    void connectAccount(account.id)
                  }}
                />
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
