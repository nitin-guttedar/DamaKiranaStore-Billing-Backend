import { Router } from 'express';
import {
  getProducts,
  syncProductsCatalog,
  getNextProductCode,
  getProductByBarcode,
  createProduct,
  bulkUploadProducts,
  updateProduct,
  deleteProduct,
  adjustStock,
  exportCsv,
  getCategories,
  createCategory
} from '../controllers/productController.js';
import { authenticate, requireRole, requireStoreAccess } from '../middleware/auth.js';
import { checkSubscription } from '../middleware/subscriptionCheck.js';

const router = Router();

router.use(authenticate, requireStoreAccess, checkSubscription);

router.get('/', getProducts);
router.post('/sync', syncProductsCatalog);
router.get('/next-code', getNextProductCode);
router.get('/export/csv', exportCsv);
router.get('/categories', getCategories);
router.post('/categories', requireRole('STORE_OWNER', 'STORE_MANAGER'), createCategory);
router.get('/barcode/:barcode', getProductByBarcode);
router.post('/', requireRole('STORE_OWNER', 'STORE_MANAGER'), createProduct);
router.post('/bulk', requireRole('STORE_OWNER', 'STORE_MANAGER'), bulkUploadProducts);
router.patch('/:id', requireRole('STORE_OWNER', 'STORE_MANAGER'), updateProduct);
router.delete('/:id', requireRole('STORE_OWNER', 'STORE_MANAGER'), deleteProduct);
router.post('/adjust-stock', requireRole('STORE_OWNER', 'STORE_MANAGER'), adjustStock);

export default router;
