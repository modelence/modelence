import { MongoClient } from 'mongodb';
import systemModule from '../system';
import packageJson from '../../package.json';
import { logError } from '../telemetry';

let client: MongoClient | null = null;
let connectPromise: Promise<MongoClient> | null = null;

export async function connect() {
  if (client) return client;
  if (connectPromise) return connectPromise;

  const mongodbUri = getMongodbUri();
  if (!mongodbUri) {
    throw new Error('MongoDB URI is not set');
  }

  const maxPoolSize = systemModule.getConfig('mongodbPoolSize');

  const newClient = new MongoClient(mongodbUri, {
    driverInfo: {
      name: 'Modelence',
      version: packageJson.version,
    },
    ignoreUndefined: true,
    maxPoolSize,
  });

  connectPromise = (async () => {
    try {
      // Connect the client to the server
      await newClient.connect();
      // Send a ping to confirm a successful connection
      await newClient.db('admin').command({ ping: 1 });
      console.log('Pinged your deployment. You successfully connected to MongoDB!');
      client = newClient;
      return newClient;
    } catch (err) {
      logError('Error connecting to MongoDB:', { error: err });
      await newClient.close().catch(() => {});
      throw err;
    } finally {
      connectPromise = null;
    }
  })();

  return connectPromise;
}

export function getMongodbUri() {
  return systemModule.getConfig('mongodbUri') || undefined;
}

export function getClient() {
  return client;
}

/**
 * Current time on the MongoDB server, so instances on different machines can be
 * compared without relying on their own clocks being in sync.
 */
export async function getDatabaseTime(): Promise<Date> {
  if (!client) {
    throw new Error('MongoDB is not connected');
  }
  const { localTime } = await client.db('admin').command({ hello: 1 });
  return localTime;
}

// export async function closeConnection() {
//   if (client) {
//     await client.close();
//     client = null;
//   }
// }
