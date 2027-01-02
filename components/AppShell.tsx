'use client'
import { usePathname } from 'next/navigation'
import { useAuth } from '@/lib/AuthContext'
import Nav from '@/components/Nav'
import MetaSendAlert from '@/components/MetaSendAlert'
export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const { session } = useAuth()
  const workspace =
    session && pathname !== '/login' && pathname !== '/change-password'
  return (
    <>
      <Nav />
      <main
        id="main-content"
        className={
          workspace
            ? 'min-w-0 px-4 py-6 sm:px-6 lg:px-6 lg:py-4'
            : 'mx-auto max-w-7xl px-4 py-6'
        }
      >
        <div className="mx-auto max-w-[1880px]">{workspace && <MetaSendAlert />}{children}</div>
      </main>
    </>
  )
}
