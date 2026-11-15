// XMX FOREX BACKEND - Deposit (Collection) + Withdraw (Disbursement)
// Works in SANDBOX and LIVE - change via ENV variables, not code

const express = require('express');
const axios = require('axios');
const cors = require('cors');
const crypto = require('crypto');
const app = express();
app.use(cors());
app.use(express.json());

// ===== CONFIG FROM RENDER ENV VARIABLES =====
const PORT = process.env.PORT || 3000;

// Disbursement (Withdraw) - from MTN Dashboard
const DISB_SUB_KEY = process.env.DISB_PRIMARY_KEY;
const DISB_API_USER = process.env.DISB_API_USER;
const DISB_API_KEY = process.env.DISB_API_KEY;

// Collection (Deposit) - from MTN Dashboard - create separate product if you don't have it yet
const COLL_SUB_KEY = process.env.COLL_PRIMARY_KEY || process.env.DISB_PRIMARY_KEY;
const COLL_API_USER = process.env.COLL_API_USER || process.env.DISB_API_USER;
const COLL_API_KEY = process.env.COLL_API_KEY || process.env.DISB_API_KEY;

// Environment: "sandbox" or "mtnuganda" (LIVE Uganda)
const TARGET_ENV = process.env.TARGET_ENV || 'sandbox'; // Change to mtnuganda for LIVE
const IS_LIVE = TARGET_ENV !== 'sandbox';

// Base URL - auto switches sandbox / live
const BASE = IS_LIVE
  ? 'https://momodeveloper.mtn.com'
  : 'https://sandbox.momodeveloper.mtn.com';

// Currency - EUR in sandbox, UGX in live
const CURRENCY = IS_LIVE ? 'UGX' : 'EUR';

const STACK_PRICE = 3750;
const WITHDRAW_FEE = 0.02;
const MIN_WITHDRAW_STACKS = 20;
const MIN_DEPOSIT_UGX = 1000;

// In-memory store for demo - replace with Firebase / DB in production
const transactions = {};

// ===== HELPERS =====
function cleanPhone(phone) {
  if (!phone) return '';
  let p = String(phone).replace(/[^0-9]/g, '');
  if (p.startsWith('0')) p = '256' + p.slice(1);
  if (p.startsWith('+256')) p = p.slice(1);
  return p;
}

async function getDisbToken() {
  const auth = Buffer.from(DISB_API_USER + ':' + DISB_API_KEY).toString('base64');
  const r = await axios.post(`${BASE}/disbursement/token/`, {}, {
    headers: { 'Ocp-Apim-Subscription-Key': DISB_SUB_KEY, 'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json' }
  });
  return r.data.access_token;
}

async function getCollToken() {
  const auth = Buffer.from(COLL_API_USER + ':' + COLL_API_KEY).toString('base64');
  const r = await axios.post(`${BASE}/collection/token/`, {}, {
    headers: { 'Ocp-Apim-Subscription-Key': COLL_SUB_KEY, 'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json' }
  });
  return r.data.access_token;
}

// ===== HEALTH CHECK =====
app.get('/', (req, res) => {
  res.json({ status: 'XMX Backend Running ✅', env: TARGET_ENV, currency: CURRENCY, live: IS_LIVE });
});

// ===== DEPOSIT - MTN COLLECTION (Request To Pay) =====
// Frontend sends: { phone, amount, email }
// amount = UGX in live, EUR amount in sandbox (we convert: 1 EUR = test amount)
app.post('/api/deposit', async (req, res) => {
  try {
    const { phone, amount, email } = req.body;
    let ugx = Math.floor(Number(amount) || 0);
    if (ugx < MIN_DEPOSIT_UGX) return res.status(400).json({ error: `Minimum deposit is ${MIN_DEPOSIT_UGX} UGX` });
    let msisdn = cleanPhone(phone);
    if (msisdn.length !== 12) return res.status(400).json({ error: 'Invalid MTN number. Use 07XXXXXXXX' });

    // In sandbox, MTN only accepts EUR - use 1 EUR for any test deposit
    let apiAmount = IS_LIVE ? String(ugx) : '1';
    let refId = crypto.randomUUID();
    let token = await getCollToken();

    await axios.post(`${BASE}/collection/v1_0/requesttopay`,
      {
        amount: apiAmount,
        currency: CURRENCY,
        externalId: 'XMX-DEP-' + Date.now(),
        payer: { partyIdType: 'MSISDN', partyId: msisdn },
        payerMessage: 'XMX Forex Deposit',
        payeeNote: 'Deposit to XMX Forex'
      },
      { headers: { 'Authorization': 'Bearer ' + token, 'X-Reference-Id': refId, 'X-Target-Environment': TARGET_ENV, 'Ocp-Apim-Subscription-Key': COLL_SUB_KEY, 'Content-Type': 'application/json' } }
    );

    transactions[refId] = { type: 'deposit', ugx, stacks: ugx / STACK_PRICE, phone: msisdn, email, status: 'PENDING', createdAt: new Date() };
    console.log('DEPOSIT REQUESTED:', refId, ugx, msisdn);
    res.json({ success: true, referenceId: refId, ugx, stacks: ugx / STACK_PRICE, message: 'Check your phone and approve the MoMo prompt' });
  } catch (e) {
    console.error('DEPOSIT ERROR:', e.response?.data || e.message);
    res.status(500).json({ error: e.response?.data || e.message });
  }
});

// Check deposit status
app.get('/api/deposit/:refId', async (req, res) => {
  try {
    let token = await getCollToken();
    let r = await axios.get(`${BASE}/collection/v1_0/requesttopay/${req.params.refId}`, {
      headers: { 'Authorization': 'Bearer ' + token, 'X-Target-Environment': TARGET_ENV, 'Ocp-Apim-Subscription-Key': COLL_SUB_KEY }
    });
    res.json(r.data);
  } catch (e) { res.status(500).json({ error: e.response?.data || e.message }); }
});

// ===== WITHDRAW - MTN DISBURSEMENT (Transfer) =====
// Frontend sends: { phone, stacks, email }
app.post('/api/withdraw', async (req, res) => {
  try {
    const { phone, stacks, email } = req.body;
    let s = parseFloat(stacks) || 0;
    if (s < MIN_WITHDRAW_STACKS) return res.status(400).json({ error: `Minimum withdraw is ${MIN_WITHDRAW_STACKS} Stacks` });
    let msisdn = cleanPhone(phone);
    if (msisdn.length !== 12) return res.status(400).json({ error: 'Invalid MTN number. Use 07XXXXXXXX' });

    let gross = s * STACK_PRICE;
    let ugx = Math.floor(gross * (1 - WITHDRAW_FEE)); // After 2% fee
    if (ugx < 100) return res.status(400).json({ error: 'Amount too small' });

    // In sandbox, use 1 EUR. In live, use real UGX
    let apiAmount = IS_LIVE ? String(ugx) : '1';
    let refId = crypto.randomUUID();
    let token = await getDisbToken();

    await axios.post(`${BASE}/disbursement/v1_0/transfer`,
      {
        amount: apiAmount,
        currency: CURRENCY,
        externalId: 'XMX-WD-' + Date.now(),
        payee: { partyIdType: 'MSISDN', partyId: msisdn },
        payerMessage: 'XMX Forex Withdraw',
        payeeNote: 'Withdraw from XMX Forex'
      },
      { headers: { 'Authorization': 'Bearer ' + token, 'X-Reference-Id': refId, 'X-Target-Environment': TARGET_ENV, 'Ocp-Apim-Subscription-Key': DISB_SUB_KEY, 'Content-Type': 'application/json' } }
    );

    transactions[refId] = { type: 'withdraw', stacks: s, ugx, phone: msisdn, email, status: 'PENDING', createdAt: new Date() };
    console.log('WITHDRAW SENT:', refId, ugx, msisdn);
    res.json({ success: true, referenceId: refId, ugx, stacks: s });
  } catch (e) {
    console.error('WITHDRAW ERROR:', e.response?.data || e.message);
    res.status(500).json({ error: e.response?.data || e.message });
  }
});

// Check withdraw status
app.get('/api/withdraw/:refId', async (req, res) => {
  try {
    let token = await getDisbToken();
    let r = await axios.get(`${BASE}/disbursement/v1_0/transfer/${req.params.refId}`, {
      headers: { 'Authorization': 'Bearer ' + token, 'X-Target-Environment': TARGET_ENV, 'Ocp-Apim-Subscription-Key': DISB_SUB_KEY }
    });
    res.json(r.data);
  } catch (e) { res.status(500).json({ error: e.response?.data || e.message }); }
});

// Get all transactions (for admin)
app.get('/api/transactions', (req, res) => {
  res.json(transactions);
});

app.listen(PORT, () => console.log(`✅ XMX Backend running on port ${PORT} | ENV: ${TARGET_ENV} | Currency: ${CURRENCY} | Live: ${IS_LIVE}`));
