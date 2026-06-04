// Query connection status from background service worker
document.addEventListener('DOMContentLoaded', () => {
  refreshStatus();
  setInterval(refreshStatus, 1000);
  document.getElementById('cloudForm').addEventListener('submit', (event) => {
    event.preventDefault();
    pairCloud();
  });
  document.getElementById('disconnectBtn').addEventListener('click', disconnectCloud);
  document.getElementById('reconnectBtn').addEventListener('click', reconnectCloud);
});

function refreshStatus() {
  chrome.runtime.sendMessage({ type: 'getStatus' }, (resp) => {
    const card = document.getElementById('card');
    const dot = document.getElementById('dot');
    const status = document.getElementById('status');
    const daemonVersion = document.getElementById('daemonVersion');
    const profileRow = document.getElementById('profileRow');
    const contextId = document.getElementById('contextId');
    const copyBtn = document.getElementById('copyBtn');
    const hint = document.getElementById('hint');
    const extVersion = document.getElementById('extVersion');
    const cloudUrl = document.getElementById('cloudUrl');

    if (resp && typeof resp.extensionVersion === 'string') {
      extVersion.textContent = `v${resp.extensionVersion}`;
    }

    if (chrome.runtime.lastError || !resp) {
      setState(card, dot, 'disconnected');
      status.textContent = 'No daemon connected';
      daemonVersion.textContent = '';
      profileRow.style.display = 'none';
      hint.style.display = 'block';
      return;
    }

    renderCloudStatus(resp.cloud);
    if (resp.cloud?.cloudUrl && !cloudUrl.value) cloudUrl.value = resp.cloud.cloudUrl;

    if (typeof resp.contextId === 'string' && resp.contextId.length > 0) {
      contextId.textContent = resp.contextId;
      profileRow.style.display = 'flex';
      copyBtn.onclick = () => copyToClipboard(resp.contextId, copyBtn);
    } else {
      profileRow.style.display = 'none';
    }

    if (resp.connected) {
      setState(card, dot, 'connected');
      status.textContent = 'Connected to daemon';
      if (typeof resp.daemonVersion === 'string') {
        daemonVersion.textContent = `daemon v${resp.daemonVersion}`;
      }
      hint.style.display = 'none';
    } else if (resp.reconnecting) {
      setState(card, dot, 'connecting');
      status.textContent = 'Reconnecting...';
      daemonVersion.textContent = '';
      hint.style.display = 'none';
    } else {
      setState(card, dot, 'disconnected');
      status.textContent = 'No daemon connected';
      daemonVersion.textContent = '';
      hint.style.display = 'block';
    }
  });
}

function renderCloudStatus(cloud) {
  const card = document.getElementById('cloudCard');
  const dot = document.getElementById('cloudDot');
  const status = document.getElementById('cloudStatus');
  const meta = document.getElementById('cloudMeta');
  const deviceRow = document.getElementById('cloudDeviceRow');
  const device = document.getElementById('cloudDevice');
  const reconnectBtn = document.getElementById('reconnectBtn');
  const disconnectBtn = document.getElementById('disconnectBtn');

  if (!cloud || !cloud.enabled) {
    setState(card, dot, 'disconnected');
    status.textContent = 'Cloud disabled';
    meta.textContent = '';
    deviceRow.style.display = 'none';
    reconnectBtn.disabled = true;
    disconnectBtn.disabled = true;
    return;
  }

  reconnectBtn.disabled = false;
  disconnectBtn.disabled = false;
  if (cloud.deviceId) {
    device.textContent = cloud.deviceName || cloud.deviceId;
    deviceRow.style.display = 'flex';
  } else {
    deviceRow.style.display = 'none';
  }

  if (cloud.state === 'connected') {
    setState(card, dot, 'connected');
    status.textContent = 'Cloud connected';
  } else if (cloud.state === 'connecting' || cloud.state === 'reconnecting') {
    setState(card, dot, 'connecting');
    status.textContent = cloud.state === 'connecting' ? 'Connecting cloud...' : 'Reconnecting cloud...';
  } else {
    setState(card, dot, 'disconnected');
    status.textContent = 'Cloud disconnected';
  }

  const parts = [];
  if (cloud.pendingResults > 0) parts.push(`${cloud.pendingResults} pending`);
  if (cloud.inFlightTasks > 0) parts.push(`${cloud.inFlightTasks} running`);
  meta.textContent = parts.join(' / ');
}

function pairCloud() {
  const cloudUrl = document.getElementById('cloudUrl');
  const pairingCode = document.getElementById('pairingCode');
  const pairBtn = document.getElementById('pairBtn');
  setCloudMessage('Pairing...');
  pairBtn.disabled = true;
  chrome.runtime.sendMessage({
    type: 'pairCloud',
    cloudUrl: cloudUrl.value,
    pairingCode: pairingCode.value,
  }, (resp) => {
    pairBtn.disabled = false;
    if (chrome.runtime.lastError || !resp?.ok) {
      setCloudMessage(resp?.error || chrome.runtime.lastError?.message || 'Pairing failed', true);
      return;
    }
    pairingCode.value = '';
    setCloudMessage('Cloud paired');
    renderCloudStatus(resp.cloud);
  });
}

function disconnectCloud() {
  setCloudMessage('Disconnecting...');
  chrome.runtime.sendMessage({ type: 'disconnectCloud' }, (resp) => {
    if (chrome.runtime.lastError || !resp?.ok) {
      setCloudMessage(resp?.error || chrome.runtime.lastError?.message || 'Disconnect failed', true);
      return;
    }
    setCloudMessage('Cloud disconnected');
    renderCloudStatus(resp.cloud);
  });
}

function reconnectCloud() {
  setCloudMessage('Reconnecting...');
  chrome.runtime.sendMessage({ type: 'reconnectCloud' }, (resp) => {
    if (chrome.runtime.lastError || !resp?.ok) {
      setCloudMessage(resp?.error || chrome.runtime.lastError?.message || 'Reconnect failed', true);
      return;
    }
    setCloudMessage('Reconnect requested');
    renderCloudStatus(resp.cloud);
    setTimeout(refreshStatus, 500);
  });
}

function setCloudMessage(text, isError = false) {
  const message = document.getElementById('cloudMessage');
  message.textContent = text;
  message.classList.toggle('error', isError);
}

function setState(card, dot, state) {
  card.classList.remove('connected', 'disconnected', 'connecting');
  card.classList.add(state);
  dot.classList.remove('connected', 'disconnected', 'connecting');
  dot.classList.add(state);
}

function copyToClipboard(text, btn) {
  navigator.clipboard.writeText(text).then(
    () => {
      const original = btn.textContent;
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('copied');
      }, 1200);
    },
    () => {
      btn.textContent = 'Failed';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
    },
  );
}
