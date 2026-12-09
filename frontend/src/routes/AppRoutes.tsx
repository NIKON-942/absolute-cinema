import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { AdminRoute } from '@/components/AdminRoute';
import { LoadingBlock } from '@/components/Spinner';
import Home from '@/pages/Home';
import Catalog from '@/pages/Catalog';

// the home page and the catalog load at once, other pages only when they are opened
const MovieDetails = lazy(() => import('@/pages/MovieDetails'));
const Watch = lazy(() => import('@/pages/Watch'));
const Login = lazy(() => import('@/pages/Login'));
const Register = lazy(() => import('@/pages/Register'));
const ForgotPassword = lazy(() => import('@/pages/ForgotPassword'));
const ResetPassword = lazy(() => import('@/pages/ResetPassword'));
const OAuthSuccess = lazy(() => import('@/pages/OAuthSuccess'));
const SubscriptionPlans = lazy(() => import('@/pages/SubscriptionPlans'));
const MockCheckout = lazy(() => import('@/pages/MockCheckout'));
const Profile = lazy(() => import('@/pages/Profile'));
const NotFound = lazy(() => import('@/pages/NotFound'));
const AdminPanel = lazy(() => import('@/pages/AdminPanel'));
const Privacy = lazy(() => import('@/pages/Privacy'));

/** All pages of the site. Private pages are wrapped in ProtectedRoute, admin pages in AdminRoute. */
export default function AppRoutes() {
  return (
    <Suspense fallback={<LoadingBlock />}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/terms" element={<Suspense fallback={<LoadingBlock />}><Privacy document="terms" /></Suspense>} />
        <Route path="/privacy" element={<Suspense fallback={<LoadingBlock />}><Privacy /></Suspense>} />
        <Route path="/catalog" element={<Catalog />} />
        <Route path="/movie/:id" element={<MovieDetails />} />
        <Route path="/watch/:id" element={<Watch />} />

        {/* auth */}
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/auth/oauth-success" element={<OAuthSuccess />} />

        {/* subscriptions */}
        <Route
          path="/plans"
          element={
            <ProtectedRoute>
              <SubscriptionPlans />
            </ProtectedRoute>
          }
        />
        <Route
          path="/mock-checkout/:sessionId"
          element={
            <ProtectedRoute>
              <MockCheckout />
            </ProtectedRoute>
          }
        />

        {/* user */}
        <Route
          path="/profile"
          element={
            <ProtectedRoute>
              <Profile />
            </ProtectedRoute>
          }
        />

        {/* admin */}
        <Route
          path="/admin"
          element={
            <AdminRoute>
              <Suspense fallback={<LoadingBlock />}>
                <AdminPanel />
              </Suspense>
            </AdminRoute>
          }
        />

        <Route path="/404" element={<NotFound />} />
        <Route path="*" element={<Navigate to="/404" replace />} />
      </Routes>
    </Suspense>
  );
}
