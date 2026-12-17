#!/usr/bin/env node
import './sdk-startup.mjs';
import { CopilotClient } from '@github/copilot-sdk';
import { installFusionAuthentication } from './fusion-auth.mjs';

installFusionAuthentication(CopilotClient);

// Load the CLI only after the shared SDK class has its startup guard.
await import('./node_modules/@microsoft/vally-cli/dist/index.js');
