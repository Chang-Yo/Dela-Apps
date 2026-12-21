import { startApp } from '@dela-agent/sdk/runtime';
import { backend } from './backend';

startApp(async (context) => backend(context));
