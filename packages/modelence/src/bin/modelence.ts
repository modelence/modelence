#!/usr/bin/env node

import { Command, Option } from 'commander';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { setup } from './setup';
import { build } from './build';
import { deploy } from './deploy';
import { exitWithError } from './actionRequired';
import { dev } from './dev';
import { start } from './start';
import { logout } from './logout';
import { init } from './init';
import { verify } from './verify';
import { registerEnvironmentCommands } from './environmentCommands';
import { loadEnv } from './config';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

const program = new Command()
  // Shown in --help as the command to run; always point users at the latest CLI.
  .name('npx modelence@latest')
  .description('Modelence CLI tool')
  .version(packageJson.version)
  // Lets `dev` pass flags like `--port` through to the script untouched.
  .enablePositionalOptions();

program
  .command('setup')
  .description('Setup Modelence environment variables')
  .option('-t, --token <token>', 'Modelence setup token (omit to authorize in the browser)')
  .option('--new', 'Connect to a new environment, created in the browser')
  .option('-h, --host <host>', 'Modelence host', 'https://cloud.modelence.com')
  .action(async (options) => {
    await setup(options);
  });

program
  .command('build')
  .description('Build the application')
  .action(async () => {
    await loadEnv();
    await build();
  });

program
  .command('deploy')
  .description(
    'Deploy the project described by modelence.config.json to a Modelence Cloud environment'
  )
  .option('-a, --app <app>', 'Application alias (default: the app in .modelence/project.json)')
  .option('-e, --env <env>', 'Environment alias (a new project without one deploys to production)')
  .option('-h, --host <host>', 'Modelence host')
  .option(
    '--prebuilt',
    'Build locally and upload the .modelence/build bundle (Modelence apps only)'
  )
  .option(
    '--skip-env-check',
    'Deploy even when variables modelence.config.json requires have no value'
  )
  .option(
    '--size <name=size>',
    'The size of a database or cache this deploy adds, e.g. main-db=postgres-free (repeatable)',
    (value: string, previous: string[] = []) => [...previous, value]
  )
  .option(
    '--rebuild-all',
    'Rebuild and restart every service, including those unchanged since the last deploy'
  )
  // Declared before --no-wait, so leaving both out keeps it undefined (deploy.ts decides).
  .option(
    '--wait',
    "Follow the build until the app is live (the default, except in an agent's shell)"
  )
  .option('--no-wait', 'Print the deployment link and the commands that check on it, then exit')
  .option(
    '--json',
    'Print the result as JSON, with what the deploy waits for approval to delete, create or restore'
  )
  .option(
    '--confirm',
    "The user confirmed the app and environment this deploy goes to (required in an agent's shell)"
  )
  /*
    Released CLIs accepted it and asked nothing, so scripts may pass it; it
    is still accepted, but confirms nothing. Agents add -y by habit, so it
    would confirm a deploy before the user has seen anything.
  */
  .addOption(new Option('-y, --yes').hideHelp())
  .addHelpText(
    'after',
    '\nAI agents: before running a deploy, tell the user the app and environment it goes to, ' +
      'and what the deploy changes there. Never pick the environment yourself. ' +
      'Pass --confirm only once they confirm.'
  )
  .action(async (options) => {
    try {
      await deploy(options);
    } catch (error) {
      exitWithError('Deploy', error, console.error);
    }
  });

program
  .command('init')
  .description('Create a modelence.config.json template for this project')
  .option('--force', 'Overwrite an existing modelence.config.json')
  .option('-h, --host <host>', 'Modelence host used for the schema URL')
  .action(async (options) => {
    try {
      await init(options);
    } catch (error) {
      console.error(`Init failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

program
  .command('verify')
  .description(
    'Rehearse a deploy locally: build the files deploy uploads and start them through the Modelence runtime'
  )
  .option(
    '--timeout <seconds>',
    'How long the runtime and app get to answer on PORT, including the first npx download',
    '120'
  )
  .action(async (options) => {
    try {
      process.exit((await verify(options)) ? 0 : 1);
    } catch (error) {
      console.error(`Verify failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

registerEnvironmentCommands(program);

program
  .command('logout')
  .description('Sign out: revoke and forget the saved Modelence Cloud logins')
  .option('-h, --host <host>', 'Only the logins for this host')
  .action(async (options) => {
    await logout(options);
  });

program
  .command('dev')
  .description(
    "Run the project's dev command (from modelence.config.json, else the package.json dev script) with the connected environment's variables"
  )
  .argument('[args...]', 'Arguments passed on to the dev command')
  .option(
    '--takeover',
    'Disconnect any instance currently holding the environment and connect this one'
  )
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (args: string[], options) => {
    await dev(options, args);
  });

program
  .command('start')
  .description('Start production server')
  .action(async () => {
    await loadEnv();
    start();
  });

program.parse(process.argv);
