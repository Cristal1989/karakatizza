import express from 'express';
import requireAdminAuth from '../middleware/requireAdminAuth.js';

export default function powerMenuRoutes(service) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/', async (req, res) => {
    try { res.json(await service.publicStatus()); }
    catch { res.status(503).json({ enabled: false }); }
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
