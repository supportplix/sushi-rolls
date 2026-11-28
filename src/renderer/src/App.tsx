import { Suspense, lazy, type ReactNode } from 'react'
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AuthProvider, useAuth } from '@/lib/auth'
import { ToastProvider } from '@/components/ui/toast'
import { AppShell, Guard } from '@/components/layout/AppShell'
import { PageLoader } from '@/components/ui/primitives'

// Route-level code splitting: each screen is fetched on first use instead of
// shipping every page (and its chart/sheet dependencies) in the entry chunk.
const BootSplash = lazy(() => import('@/pages/AuthScreens').then((m) => ({ default: m.BootSplash })))
const Connect = lazy(() => import('@/pages/AuthScreens').then((m) => ({ default: m.Connect })))
const SchemaGuide = lazy(() => import('@/pages/AuthScreens').then((m) => ({ default: m.SchemaGuide })))
const Setup = lazy(() => import('@/pages/AuthScreens').then((m) => ({ default: m.Setup })))
const Login = lazy(() => import('@/pages/AuthScreens').then((m) => ({ default: m.Login })))
const Dashboard = lazy(() => import('@/pages/Dashboard'))
const LivePage = lazy(() => import('@/pages/LivePage'))
const PosPage = lazy(() => import('@/pages/PosPage'))
const OrdersPage = lazy(() => import('@/pages/OrdersPage'))
const TablesPage = lazy(() => import('@/pages/TablesPage'))
const KdsPage = lazy(() => import('@/pages/KdsPage'))
const MenuPage = lazy(() => import('@/pages/MenuPage'))
const InventoryPage = lazy(() => import('@/pages/InventoryPage'))
const PurchasesPage = lazy(() => import('@/pages/PurchasesPage'))
const SuppliersPage = lazy(() => import('@/pages/SuppliersPage'))
const CustomersPage = lazy(() => import('@/pages/CustomersPage'))
const ExpensesPage = lazy(() => import('@/pages/ExpensesPage'))
const CashPage = lazy(() => import('@/pages/CashPage'))
const EmployeesPage = lazy(() => import('@/pages/EmployeesPage'))
const ReportsPage = lazy(() => import('@/pages/ReportsPage'))
const UsersPage = lazy(() => import('@/pages/UsersPage'))
const SettingsPage = lazy(() => import('@/pages/SettingsPage'))
const TrashPage = lazy(() => import('@/pages/TrashPage'))

/**
 * Suspense is applied around each screen rather than around the whole router so
 * the app shell / guard stays mounted (no sidebar flash) while a chunk loads.
 */
function LazyBoundary({ children }: { children: ReactNode }): JSX.Element {
  return <Suspense fallback={<PageLoader />}>{children}</Suspense>
}

function Root(): JSX.Element {
  const { phase } = useAuth()

  if (phase === 'booting')
    return (
      <LazyBoundary>
        <BootSplash />
      </LazyBoundary>
    )
  if (phase === 'connect')
    return (
      <LazyBoundary>
        <Connect />
      </LazyBoundary>
    )
  if (phase === 'schema')
    return (
      <LazyBoundary>
        <SchemaGuide />
      </LazyBoundary>
    )
  if (phase === 'setup')
    return (
      <LazyBoundary>
        <Setup />
      </LazyBoundary>
    )
  if (phase === 'login')
    return (
      <LazyBoundary>
        <Login />
      </LazyBoundary>
    )

  return (
    <HashRouter>
      <Routes>
        <Route
          path="/kds"
          element={
            <Guard perm="kds.use">
              <LazyBoundary>
                <KdsPage />
              </LazyBoundary>
            </Guard>
          }
        />
        <Route element={<AppShell />}>
          <Route
            index
            element={
              <Guard perm="dashboard.view">
                <LazyBoundary>
                  <Dashboard />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/live"
            element={
              <Guard perm="dashboard.view">
                <LazyBoundary>
                  <LivePage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/pos"
            element={
              <Guard perm="pos.use">
                <LazyBoundary>
                  <PosPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/orders"
            element={
              <Guard perm="orders.view">
                <LazyBoundary>
                  <OrdersPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/tables"
            element={
              <Guard perm="tables.manage">
                <LazyBoundary>
                  <TablesPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/menu"
            element={
              <Guard perm="menu.view">
                <LazyBoundary>
                  <MenuPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/inventory"
            element={
              <Guard perm="inventory.view">
                <LazyBoundary>
                  <InventoryPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/purchases"
            element={
              <Guard perm="purchases.view">
                <LazyBoundary>
                  <PurchasesPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/suppliers"
            element={
              <Guard perm="suppliers.view">
                <LazyBoundary>
                  <SuppliersPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/customers"
            element={
              <Guard perm="customers.view">
                <LazyBoundary>
                  <CustomersPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/expenses"
            element={
              <Guard perm="expenses.view">
                <LazyBoundary>
                  <ExpensesPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/cash"
            element={
              <Guard perm={['cash.manage', 'cash.review']}>
                <LazyBoundary>
                  <CashPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/employees"
            element={
              <Guard perm="employees.view">
                <LazyBoundary>
                  <EmployeesPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/reports"
            element={
              <Guard perm="reports.view">
                <LazyBoundary>
                  <ReportsPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/users"
            element={
              <Guard perm="users.manage">
                <LazyBoundary>
                  <UsersPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/settings"
            element={
              <Guard perm={['settings.manage', 'backup.manage']}>
                <LazyBoundary>
                  <SettingsPage />
                </LazyBoundary>
              </Guard>
            }
          />
          <Route
            path="/admin/trash"
            element={
              <Guard perm="users.manage" roles={['owner', 'super_admin']}>
                <LazyBoundary>
                  <TrashPage />
                </LazyBoundary>
              </Guard>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  )
}

export default function App(): JSX.Element {
  return (
    <ToastProvider>
      <AuthProvider>
        <Root />
      </AuthProvider>
    </ToastProvider>
  )
}
