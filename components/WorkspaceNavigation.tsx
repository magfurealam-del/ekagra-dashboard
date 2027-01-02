'use client'
import { useState, type ComponentType, type ReactNode } from 'react'
import {
  BarChart3,
  ChevronDown,
  CalendarDays,
  CalendarClock,
  ClipboardPlus,
  FileUp,
  HeartHandshake,
  LayoutDashboard,
  LogOut,
  Menu,
  PhoneOutgoing,
  Send,
  Settings,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

type NavLinkProps = {
  href: string
  children: ReactNode
  className?: string
  onClick?: () => void
  'aria-current'?: 'page'
}
const groups: {
  label: string
  adminOnly?: boolean
  links: { href: string; label: string; short?: string; icon: LucideIcon }[]
}[] = [
  {
    label: 'Intelligence',
    adminOnly: true,
    links: [
      {
        href: '/admin-dashboard',
        label: 'Executive dashboard',
        short: 'Dashboard',
        icon: LayoutDashboard,
      },
    ],
  },
  {
    label: 'Daily operations',
    links: [
      { href: '/', label: 'Lead intake', icon: ClipboardPlus },
      { href: '/patients', label: 'Patients', icon: Users },
      { href: '/calendar', label: 'Appointments', icon: CalendarDays },
      { href: '/lead-outcomes', label: 'Lead to visit outcomes', short: 'Lead outcomes', icon: BarChart3 },
      { href: '/outgoing-calls', label: 'Outbound calls', icon: PhoneOutgoing },
      {
        href: '/outgoing-calls/checkins',
        label: 'Offers & Check-ins',
        short: 'Check-ins',
        icon: HeartHandshake,
      },
      {
        href: '/doctor-availability',
        label: 'Doctor availability',
        short: 'Doctors',
        icon: CalendarClock,
      },
      { href: '/call-kpis', label: 'Call performance', short: 'Call KPIs', icon: BarChart3 },
    ],
  },
  {
    label: 'Administration',
    adminOnly: true,
    links: [
      { href: '/admin/mis-upload', label: 'MIS imports', icon: FileUp },
      {
        href: '/admin/appointment-review',
        label: 'Appointment review',
        short: 'Appt review',
        icon: CalendarClock,
      },
      {
        href: '/admin/marketing-review',
        label: 'Attribution review',
        short: 'Attribution',
        icon: ShieldCheck,
      },
      { href: '/admin/data-review', label: 'Data review', icon: ShieldCheck },
      { href: '/admin/meta-conversions', label: 'Meta conversions', short: 'Meta', icon: Send },
      { href: '/settings', label: 'Settings', icon: Settings },
    ],
  },
]
const allHrefs = groups.flatMap((group) => group.links.map((link) => link.href))
function isActive(pathname: string, href: string) {
  return (
    pathname === href ||
    (href !== '/' &&
      pathname.startsWith(`${href}/`) &&
      !allHrefs.some(
        (other) =>
          other.length > href.length &&
          (pathname === other || pathname.startsWith(`${other}/`)),
      ))
  )
}
function Anchor(props: NavLinkProps) {
  return <a {...props} />
}
export function WorkspaceNavigation({
  pathname,
  isAdmin,
  name,
  role,
  signOut,
  LinkComponent = Anchor,
}: {
  pathname: string
  isAdmin: boolean
  name: string
  role: string
  signOut: () => void
  LinkComponent?: ComponentType<NavLinkProps>
}) {
  const [open, setOpen] = useState(false)
  const navigation = (
    <>
      <div className="px-5 pb-7 pt-7">
        <div className="text-[24px] font-semibold tracking-[-1px] text-slate-900">
          ekagra<span className="text-teal-700">.</span>
        </div>
        <div className="mt-1 text-xs font-medium tracking-wide text-slate-500">
          CALL CENTER · DHANMONDI
        </div>
      </div>
      <nav
        aria-label="Main navigation"
        className="flex-1 space-y-7 overflow-y-auto px-3"
      >
        {groups
          .filter((group) => !group.adminOnly || isAdmin)
          .map((group) => (
            <div key={group.label}>
              <p className="mb-2 px-3 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                {group.label}
              </p>
              <div className="space-y-1">
                {group.links.map(({ href, label, icon: Icon }) => {
                  const active = isActive(pathname, href)
                  return (
                    <LinkComponent
                      key={href}
                      href={href}
                      onClick={() => setOpen(false)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                        active
                          ? 'bg-teal-50 text-teal-800'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
                      )}
                    >
                      <Icon
                        className="size-[18px] shrink-0"
                        aria-hidden="true"
                      />
                      {label}
                    </LinkComponent>
                  )
                })}
              </div>
            </div>
          ))}
      </nav>
      <div className="mt-6 flex items-center gap-3 border-t p-4">
        <div
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-slate-100 text-sm font-semibold text-slate-600"
          aria-hidden="true"
        >
          {name.slice(0, 1).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{name}</p>
          <p className="text-xs capitalize text-slate-500">
            {role.replace(/_/g, ' ')}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={signOut}
          aria-label="Sign out"
        >
          <LogOut />
        </Button>
      </div>
    </>
  )
  return (
    <>
      <a
        className="sr-only fixed left-3 top-3 z-[100] rounded-md bg-white px-4 py-3 text-teal-800 shadow focus:not-sr-only"
        href="#main-content"
      >
        Skip to content
      </a>
      {/* Desktop: one bar across the top, so pages get the full width. */}
      <header className="sticky top-0 z-30 hidden h-14 items-center gap-4 border-b bg-white px-4 lg:flex">
        <div className="flex shrink-0 items-baseline gap-2">
          <span className="text-[20px] font-semibold tracking-[-1px] text-slate-900">
            ekagra<span className="text-teal-700">.</span>
          </span>
          <span className="hidden text-[10px] font-medium tracking-wide text-slate-500 2xl:inline">
            CALL CENTER · DHANMONDI
          </span>
        </div>
        <nav
          aria-label="Main navigation"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {groups
            .filter((group) => !group.adminOnly || isAdmin)
            .map((group, gi) => {
              // Administration sits in one menu, so the bar fits a laptop screen without scrolling.
              if (group.label === 'Administration') {
                const activeLink = group.links.find(({ href }) => isActive(pathname, href))
                return (
                  <div key={group.label} className="ml-1 flex shrink-0 items-center border-l pl-1.5">
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          className={cn(
                            'flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-teal-600',
                            activeLink
                              ? 'bg-teal-50 text-teal-800'
                              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 data-[state=open]:bg-slate-100',
                          )}
                        >
                          <Settings className="size-4 shrink-0" aria-hidden="true" />
                          {activeLink ? activeLink.short ?? activeLink.label : 'Admin'}
                          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          align="end"
                          sideOffset={6}
                          className="z-50 min-w-56 rounded-lg border border-slate-200 bg-white p-1 shadow-md"
                        >
                          <DropdownMenu.Label className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                            {group.label}
                          </DropdownMenu.Label>
                          {group.links.map(({ href, label, icon: Icon }) => {
                            const active = isActive(pathname, href)
                            return (
                              <DropdownMenu.Item key={href} asChild>
                                <LinkComponent
                                  href={href}
                                  aria-current={active ? 'page' : undefined}
                                  className={cn(
                                    'flex h-9 cursor-pointer items-center gap-2 rounded-md px-2.5 text-[13px] font-medium outline-none data-[highlighted]:bg-slate-100',
                                    active ? 'bg-teal-50 text-teal-800' : 'text-slate-700',
                                  )}
                                >
                                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                                  {label}
                                </LinkComponent>
                              </DropdownMenu.Item>
                            )
                          })}
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  </div>
                )
              }
              return (
              <div
                key={group.label}
                role="group"
                aria-label={group.label}
                className={cn('flex shrink-0 items-center gap-0.5', gi > 0 && 'ml-1 border-l pl-1.5')}
              >
                {group.links.map(({ href, label, short, icon: Icon }) => {
                  const active = isActive(pathname, href)
                  return (
                    <LinkComponent
                      key={href}
                      href={href}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] font-medium transition-colors',
                        active
                          ? 'bg-teal-50 text-teal-800'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
                      )}
                    >
                      <Icon className="hidden size-4 shrink-0 xl:block" aria-hidden="true" />
                      {short ?? label}
                    </LinkComponent>
                  )
                })}
              </div>
              )
            })}
        </nav>
        <div className="flex shrink-0 items-center gap-2 border-l pl-3">
          <div
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600"
            aria-hidden="true"
          >
            {name.slice(0, 1).toUpperCase()}
          </div>
          <div className="hidden min-w-0 leading-tight 2xl:block">
            <p className="max-w-[140px] truncate text-[13px] font-medium">{name}</p>
            <p className="text-[11px] capitalize text-slate-500">{role.replace(/_/g, ' ')}</p>
          </div>
          <Button variant="ghost" size="icon" onClick={signOut} aria-label="Sign out">
            <LogOut />
          </Button>
        </div>
      </header>
      <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b bg-white px-4 lg:hidden">
        <span className="font-semibold">Ekagra Call Center</span>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" className="h-11 gap-2">
              <Menu />
              Menu
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-72 gap-0 p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>Workspace navigation</SheetTitle>
              <SheetDescription>
                Executive insights and call-center operations
              </SheetDescription>
            </SheetHeader>
            {navigation}
          </SheetContent>
        </Sheet>
      </header>
    </>
  )
}
