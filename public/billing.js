/* OpsCopilot-Lite — Billing Dashboard client logic
 *
 * Fetches the user's plan from GET /api/user/plan and renders the billing UI.
 * Handles Stripe Checkout and Customer Portal redirects.
 * Relies on auth.js (shared with the main app) for session management.
 */

(function () {
  'use strict';

  // ── DOM refs ────────────────────────────────────────────────────────
  var $loading    = document.getElementById('billingLoading');
  var $error      = document.getElementById('billingError');
  var $errorMsg   = document.getElementById('billingErrorMsg');
  var $success    = document.getElementById('billingSuccess');
  var $successMsg = document.getElementById('billingSuccessMsg');
  var $content    = document.getElementById('billingContent');

  var $planLabel  = document.getElementById('planLabel');
  var $statusBadge = document.getElementById('statusBadge');
  var $planMessage = document.getElementById('planMessage');
  var $renewalInfo = document.getElementById('renewalInfo');

  var $upgradeBtn  = document.getElementById('upgradeBtn');
  var $manageBtn   = document.getElementById('manageBtn');
  var $actionSpinner = document.getElementById('actionSpinner');

  var $accountMenu = document.getElementById('accountMenu');
  var $accountEmail = document.getElementById('accountEmail');
  var $accountAvatarBtn = document.getElementById('accountAvatarBtn');
  var $accountInitial = document.getElementById('accountInitial');
  var $accountDropdown = document.getElementById('accountDropdown');
  var $accountDropdownEmail = document.getElementById('accountDropdownEmail');
  var $signOutBtn  = document.getElementById('signOutBtn');
  var $signInBtn   = document.getElementById('signInBtn');

  // ── State ───────────────────────────────────────────────────────────
  var _redirecting = false;

  function track(eventName, properties) {
    if (typeof window.track !== 'function') return;
    try {
      window.track(eventName, properties || {});
    } catch (_) {}
  }

  // ── Helpers ─────────────────────────────────────────────────────────
  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  function showError(msg) {
    $errorMsg.textContent = msg;
    show($error);
  }

  function formatDate(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleDateString(undefined, {
        year: 'numeric', month: 'long', day: 'numeric'
      });
    } catch (_) {
      return iso;
    }
  }

  // ── Auth helpers ────────────────────────────────────────────────────
  async function getAuthHeaders() {
    if (!window.authModule || !window.authModule.isConfigured()) return null;
    var token = await window.authModule.getToken();
    if (!token) return null;
    return { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  }

  // ── Render plan state ──────────────────────────────────────────────
  fetch('/api/billing/price').then(response => response.json()).then(({ price }) => {
    if (!price || !Number.isFinite(price.amount)) return;
    const currencyFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: price.currency });
    const exponent = currencyFormat.resolvedOptions().maximumFractionDigits;
    document.getElementById('publicPlanPrice').textContent = currencyFormat.format(price.amount / (10 ** exponent)) +
      ' / ' + (price.intervalCount > 1 ? price.intervalCount + ' ' + price.interval + 's' : (price.interval || 'billing period'));
  }).catch(() => {});

  function renderPlan(data) {
    var plan   = data.plan || 'free';
    var status = data.subscriptionStatus || 'inactive';
    var end    = data.currentPeriodEnd || null;

    // Plan label
    $planLabel.textContent = plan === 'pro' ? 'Pro' : 'Free';
    if (plan === 'pro' && new URLSearchParams(location.search).get('billing') === 'success') {
      $successMsg.textContent = 'Your Pro plan is active.';
      show($success);
      history.replaceState({}, '', location.pathname);
    }

    // Status badge
    var statusText = String(status || '').replace(/_/g, ' ');
    $statusBadge.textContent = statusText.charAt(0).toUpperCase() + statusText.slice(1);
    var tone = { active: 'pill-run', trialing: 'pill-run', past_due: 'pill-caution', unpaid: 'pill-stop', canceled: '', inactive: '' }[status];
    $statusBadge.className = 'pill' + (tone ? ' ' + tone : '');
    $statusBadge.hidden = !status;

    // Plan message
    var messages = {
      'free|inactive':  'You are currently using the Free plan.',
      'free|canceled':  'Your Pro subscription has been canceled. You are now on the Free plan.',
      'pro|active':     'Your Pro subscription is active.',
      'pro|canceled':   'Your Pro plan will end at the end of the billing period.',
      'free|past_due':  'Your payment is past due. Please update your payment method.',
      'pro|past_due':   'Your payment is past due. Please update your payment method.'
    };
    var key = plan + '|' + status;
    $planMessage.textContent = messages[key] || 'You are on the ' + plan.charAt(0).toUpperCase() + plan.slice(1) + ' plan.';

    // Renewal info
    if (end && (status === 'active' || status === 'canceled')) {
      var label = status === 'active' ? 'Renews' : 'Access ends';
      $renewalInfo.textContent = label + ': ' + formatDate(end);
      show($renewalInfo);
    } else {
      hide($renewalInfo);
    }

    // Action buttons
    if (plan === 'pro' && ['active', 'trialing'].includes(status)) {
      hide($upgradeBtn);
      show($manageBtn);
    } else if (plan === 'pro' && status === 'canceled') {
      hide($upgradeBtn);
      show($manageBtn);
    } else if (['past_due', 'unpaid'].includes(status)) {
      hide($upgradeBtn);
      show($manageBtn);
    } else {
      show($upgradeBtn);
      hide($manageBtn);
    }

    // Show content
    hide($loading);
    show($content);
    track('billing_plan_loaded', { plan: plan, status: status });
  }

  // ── Fetch billing data ─────────────────────────────────────────────
  async function loadBillingData() {
    var headers = await getAuthHeaders();
    if (!headers) {
      hide($loading);
      showError('Please sign in to view your billing information.');
      show($signInBtn);
      return;
    }

    try {
      var res = await fetch('/api/user/plan', { headers: headers });
      if (res.status === 401) {
        hide($loading);
        showError('Your session has expired. Please sign in again.');
        show($signInBtn);
        return;
      }
      if (!res.ok) {
        var errBody = await res.json().catch(function () { return {}; });
        throw new Error(errBody.error || 'Failed to load billing data.');
      }
      var data = await res.json();
      renderPlan(data);
    } catch (err) {
      hide($loading);
      showError(err.message || 'Could not load billing information.');
    }
  }

  // ── Stripe Checkout (upgrade) ──────────────────────────────────────
  async function handleUpgrade() {
    if (_redirecting) return;
    _redirecting = true;
    $upgradeBtn.disabled = true;
    show($actionSpinner);
    track('upgrade_btn_clicked', { source: 'billing_page' });

    try {
      var headers = await getAuthHeaders();
      if (!headers) throw new Error('Not authenticated.');

      var res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: headers
      });

      if (!res.ok) {
        var body = await res.json().catch(function () { return {}; });
        throw new Error(body.error || 'Could not start checkout.');
      }

      var data = await res.json();
      if (data.url) {
        track('checkout_started', { source: 'billing_page' });
        window.location.href = data.url;
        return; // page will navigate away
      }
      throw new Error('No checkout URL returned.');
    } catch (err) {
      _redirecting = false;
      $upgradeBtn.disabled = false;
      hide($actionSpinner);
      showError(err.message);
    }
  }

  // ── Stripe Portal (manage) ─────────────────────────────────────────
  async function handleManage() {
    if (_redirecting) return;
    _redirecting = true;
    $manageBtn.disabled = true;
    show($actionSpinner);
    track('billing_portal_clicked', { source: 'billing_page' });

    try {
      var headers = await getAuthHeaders();
      if (!headers) throw new Error('Not authenticated.');

      var res = await fetch('/api/billing/portal', {
        method: 'POST',
        headers: headers
      });

      if (!res.ok) {
        var body = await res.json().catch(function () { return {}; });
        throw new Error(body.error || 'Could not open billing portal.');
      }

      var data = await res.json();
      if (data.url) {
        window.location.href = data.url;
        return;
      }
      throw new Error('No portal URL returned.');
    } catch (err) {
      _redirecting = false;
      $manageBtn.disabled = false;
      hide($actionSpinner);
      showError(err.message);
    }
  }

  // ── URL query string banners ───────────────────────────────────────
  function checkReturnParams() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('billing') === 'success') {
      $successMsg.textContent = 'Checkout returned. Waiting for subscription confirmation.';
      show($success);
    } else if (params.get('billing') === 'cancelled') {
      showError('Checkout was cancelled. No changes were made.');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }

  // ── Auth UI (header menu) ──────────────────────────────────────────
  function setupAuthUI() {
    if (!window.authModule || !window.authModule.isConfigured()) {
      show($signInBtn);
      return;
    }

    window.authModule.onAuthChange(async function (_event, session) {
      if (session) {
        var email = session.user.email || '';
        $accountEmail.textContent = email;
        if ($accountDropdownEmail) $accountDropdownEmail.textContent = email;
        if ($accountInitial) $accountInitial.textContent = email ? email.charAt(0).toUpperCase() : '?';
        show($accountMenu);
        hide($signInBtn);
      } else {
        hide($accountMenu);
        show($signInBtn);
      }
    });

    // Avatar dropdown toggle
    if ($accountAvatarBtn && $accountDropdown) {
      $accountAvatarBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var isOpen = !$accountDropdown.classList.contains('hidden');
        if (isOpen) {
          $accountDropdown.classList.add('hidden');
          $accountAvatarBtn.setAttribute('aria-expanded', 'false');
        } else {
          $accountDropdown.classList.remove('hidden');
          $accountAvatarBtn.setAttribute('aria-expanded', 'true');
        }
      });
      document.addEventListener('click', function (e) {
        if (!$accountDropdown.classList.contains('hidden') &&
            !$accountDropdown.contains(e.target) &&
            e.target !== $accountAvatarBtn &&
            !$accountAvatarBtn.contains(e.target)) {
          $accountDropdown.classList.add('hidden');
          $accountAvatarBtn.setAttribute('aria-expanded', 'false');
        }
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          $accountDropdown.classList.add('hidden');
          $accountAvatarBtn.setAttribute('aria-expanded', 'false');
        }
      });
    }

    // Sign out
    $signOutBtn.addEventListener('click', async function () {
      await window.authModule.signOut();
      window.location.href = '/';
    });

    // Sign in — redirect to main app where the auth modal lives
    $signInBtn.addEventListener('click', function () {
      window.location.href = '/';
    });
  }

  // ── Init ───────────────────────────────────────────────────────────
  async function init() {
    checkReturnParams();

    // Wire up buttons
    $upgradeBtn.addEventListener('click', handleUpgrade);
    $manageBtn.addEventListener('click', handleManage);

    // Init auth module
    if (window.authModule) {
      await window.authModule.init();
    }

    setupAuthUI();

    // Load billing data
    await loadBillingData();
  }

  // Kick off once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
