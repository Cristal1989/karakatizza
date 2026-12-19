import express from 'express';
import requireAdminAuth from '../middleware/requireAdminAuth.js';
import { conflictResponse } from '../services/power-menu.mjs';

export default function powerMenuRoutes(service) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/', async (req, res) => {
    try { res.json(await service.publicStatus()); }
    catch { res.status(503).json({ enabled: false }); }
  });
  router.post('/check-pickup', async (req, res) => {
    const { productIds, date, time } = req.body ?? {};
    if (!Array.isArray(productIds) || productIds.length > 200 ||
        productIds.some(id => typeof id !== 'string' || id.length > 128) ||
        typeof date !== 'string' || date.length > 10 || typeof time !== 'string' || time.length > 80) {
      return res.status(400).json({ message: 'Некоректні дані для перевірки часу.' });
    }
    try {
      await service.check(undefined, {
        mode: 'pickup', needExactTime: true, fulfillment: { date, timeText: time },
        items: productIds.map(productId => ({ productId }))
      });
      res.json({ allowed: true });
    } catch (error) {
      if (error?.code === 'POWER_MENU_UNAVAILABLE') return res.status(409).json(conflictResponse(error));
      res.status(503).json({ message: 'Перевірка часу тимчасово недоступна.' });
    }
  });
  router.get('/admin', requireAdminAuth, async (req, res) => {
    try { res.json(await service.adminStatus()); }
    catch { res.status(503).json({ message: 'Налаштування тимчасово недоступні' }); }
  });
  router.put('/admin', requireAdminAuth, async (req, res) => {
    try { await service.update(req.body); res.json(await service.adminStatus()); }
    catch { res.status(400).json({ message: 'Не вдалося зберегти налаштування. Перевірте вибрані товари, групу та час.' }); }
  });
  router.post('/admin/disable', requireAdminAuth, async (req, res) => {
    try { await service.disable(); res.json({ enabled: false }); }
    catch { res.status(503).json({ message: 'Не вдалося вимкнути обмеження' }); }
  });
  return router;
}
