import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Point DB_PATH to server/data/kiranaos.db if not explicitly provided
if (!process.env.DB_PATH) {
  process.env.DB_PATH = path.resolve(__dirname, '../server/data/kiranaos.db');
}

const { runMigrations } = await import('../server/src/db/migrate.js');
const { syncLocalCatalogToMongo } = await import('../server/src/db/mongo.js');

runMigrations();
const result = await syncLocalCatalogToMongo();
console.log('[KiranaOS] Synced local catalog to MongoDB Atlas:', result);
process.exit(0);
