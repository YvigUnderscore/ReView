// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describeEventBusContract } from './event-bus-contract.js';
import { createMemoryEventHub } from './memory-event-bus.js';

const hub = createMemoryEventHub();

describeEventBusContract('in-memory hub', { create: () => Promise.resolve(hub.connect()) });
