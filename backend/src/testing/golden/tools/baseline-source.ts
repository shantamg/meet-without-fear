/** Print the ordered migration files used to build golden templates. */
import * as path from 'path';
import { targetMigrationPaths } from '../target-baseline';

for (const file of targetMigrationPaths()) console.log(path.relative(path.resolve(__dirname, '../../../..'), file));
