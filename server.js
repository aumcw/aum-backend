const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const fetch = require('node-fetch');
const FormData = require('form-data');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(cors());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ─── WhatsApp webhook verification (Meta requires this) ───────────────────────
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
    console.log('Webhook verified');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// ─── Incoming WhatsApp message handler ───────────────────────────────────────
app.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    const entry = body?.entry?.[0]?.changes?.[0]?.value;
    const messages = entry?.messages;
    if (!messages) return res.sendStatus(200);

    const msg = messages[0];
    const from = msg.from; // sender's WhatsApp number

    // Only process messages from the owner's number
    if (from !== process.env.OWNER_WA_NUMBER) {
      return res.sendStatus(200);
    }

    // ── Image message (photo of garment) ──────────────────────────────────────
    if (msg.type === 'image') {
      const mediaId = msg.image.id;
      const caption = msg.image.caption || '';

      // Parse caption: "Sherwani Royale | ₹12500 | S,M,L,XL"
      const parts = caption.split('|').map(s => s.trim());
      const name = parts[0] || 'New Item';
      const price = parts[1] || '';
      const sizes = parts[2] ? parts[2].split(',').map(s => s.trim()) : [];

      // Download image from WhatsApp
      const mediaUrl = await getMediaUrl(mediaId);
      const imgBuffer = await downloadMedia(mediaUrl);

      // Upload image to Supabase Storage
      const filename = `products/${Date.now()}_${mediaId}.jpg`;
      const { error: uploadErr } = await supabase.storage
        .from('product-images')
        .upload(filename, imgBuffer, { contentType: 'image/jpeg' });

      if (uploadErr) throw uploadErr;

      const { data: { publicUrl } } = supabase.storage
        .from('product-images')
        .getPublicUrl(filename);

      // Save product to Supabase DB
      const { error: dbErr } = await supabase
        .from('products')
        .insert({ name, price, sizes, image_url: publicUrl, active: true });

      if (dbErr) throw dbErr;

      // Confirm back to owner via WhatsApp
      await sendWhatsAppText(from,
        `✅ Product added!\n*${name}*\nPrice: ${price}\nSizes: ${sizes.join(', ')}`
      );
    }

    // ── Text command: "DELETE <product_name>" ─────────────────────────────────
    if (msg.type === 'text') {
      const text = msg.text.body.trim();
      if (text.toUpperCase().startsWith('DELETE ')) {
        const name = text.slice(7).trim();
        const { error } = await supabase
          .from('products')
          .update({ active: false })
          .ilike('name', name);
        if (!error) {
          await sendWhatsAppText(from, `🗑️ "${name}" has been hidden from the website.`);
        }
      }
      // List products command
      if (text.toUpperCase() === 'LIST') {
        const { data } = await supabase
          .from('products')
          .select('name, price, active')
          .order('created_at', { ascending: false })
          .limit(10);
        const list = data?.map(p =>
          `${p.active ? '✅' : '❌'} ${p.name} — ${p.price}`
        ).join('\n') || 'No products yet.';
        await sendWhatsAppText(from, `📦 Products:\n${list}`);
      }
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err);
    res.sendStatus(200); // always 200 to WhatsApp
  }
});

// ─── Public API: fetch products for the website ───────────────────────────────
app.get('/api/products', async (req, res) => {
  const { data, error } = await supabase
    .from('products')
    .select('*')
    .eq('active', true)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function getMediaUrl(mediaId) {
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${mediaId}`,
    { headers: { Authorization: `Bearer ${process.env.WA_TOKEN}` } }
  );
  const json = await res.json();
  return json.url;
}

async function downloadMedia(url) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}` }
  });
  return res.buffer();
}

async function sendWhatsAppText(to, text) {
  await fetch(
    `https://graph.facebook.com/v19.0/${process.env.WA_PHONE_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.WA_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text }
      })
    }
  );
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));