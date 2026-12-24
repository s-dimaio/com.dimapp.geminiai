'use strict';

const { Type } = require('@google/genai');

/**
 * Returns the complete list of MCP tool definitions in Gemini function-calling format.
 *
 * This module is intentionally a pure function with no side effects and no dependencies
 * on {@link HomeyMCPAdapter} or any Homey runtime objects. Keeping tool schemas decoupled
 * from the adapter logic makes them easier to maintain, review, and unit test independently.
 *
 * * Each tool definition includes:
 * - A `name` field used by Gemini to invoke the tool.
 * - A rich Markdown `description` that guides the model on when and how to use the tool.
 * - An `inputSchema` that formally constrains the types and shapes of each parameter,
 *   including nested JSON schemas where appropriate, to reduce hallucinated argument formats.
 *
 * Note: The `GeminiClient` dynamically injects a `gemini_model` parameter schema
 * into every tool's properties at runtime. This dynamic parameter contains the enum
 * values and descriptions configured in the user's settings, ensuring model selection
 * remains fully dynamic and synchronized with the app configurations.
 *
 * @public
 * @returns {Array<{name: string, description: string, inputSchema: object}>}
 *   Array of MCP tool definition objects ready to be passed to the Gemini API `tools` config.
 * @example
 * const { getTools } = require('./ToolSchema');
 * const tools = getTools();
 * // tools[0].name === 'control_device'
 */
function getTools() {
    return [
        {
            name: 'control_device',
            description: `
                Control a Homey device by changing a capability value.

                **Use this to:**
                - Turn devices on/off
                - Adjust brightness
                - Set temperature
                - Change volume

                **Examples:**
                - Turn light on: \`capability='onoff'\`, \`value=true\`
                - Dim to 50%: \`capability='dim'\`, \`value=0.5\`
                - Set thermostat to 21°C: \`capability='target_temperature'\`, \`value=21\`

                **IMPORTANT:** You must **ALWAYS** use the exact device name and the correct capability name.
                **Fallback:** If the specific command is not available here (e.g. "reset", "start program"), check \`discover_flow_cards\`.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceName: {
                        type: Type.STRING,
                        description: "Exact device name. This must **ALWAYS** be provided in all requests. Gemini infers this from user queries or discovers it via discover_resources."
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true, obtaining the ID from the matches array. Do not guess UUIDs."
                    },
                    capability: {
                        type: Type.STRING,
                        description: "Capability to control. Common values: 'onoff' (true/false for on/off), 'dim' (0.0-1.0 for brightness), 'target_temperature' (number in degrees), 'volume_set' (0.0-1.0 for volume), 'windowcoverings_state' ('up'/'idle'/'down'). Check device state first to see available capabilities."
                    },
                    value: {
                        description: "Value to set. You must **ALWAYS** pass a native JSON primitive matching the capability type — **❌ NEVER** pass a stringified value. Type depends on capability: boolean (true=on, false=off) for 'onoff'; number 0.0–1.0 for 'dim' or 'volume_set'; number in °C for 'target_temperature'; string ('up'/'idle'/'down') for 'windowcoverings_state'; string for 'thermostat_mode' or other enum-based capabilities."
                    }
                },
                required: ['deviceName', 'capability', 'value']
            }
        },
        {
            name: 'trigger_flow',
            description: `
                Trigger/execute a Homey Flow (automation).

                **Use this to activate:**
                - Scenes (e.g., 'Good Morning', 'Movie Time')
                - Complex automations (e.g., 'Away Mode')

                **Requirements:**
                - Flow must exist in Homey
                - Flow must be enabled
                - You need the **exact flow name**`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    flowName: {
                        type: Type.STRING,
                        description: "Exact name of the Flow to trigger (e.g., 'Good Morning', 'Evening Lights', 'Away Mode'). The Flow name must **ALWAYS** match exactly as defined in Homey."
                    },
                    args: {
                        type: Type.OBJECT,
                        description: "Optional arguments/tokens to pass to the flow (for Advanced Flows with arguments). Key-value pairs."
                    }
                },
                required: ['flowName']
            }
        },
        {
            name: 'get_device_state',
            description: `
                 **REQUIRED** to check the current state of any Homey device.

                 **Use this for:**
                 - Check if light is on/off
                 - Read current temperature
                 - Query any device capability value

                 **Response includes:**
                 - \`available\`: whether the device is reachable.
                 - \`unavailableMessage\`: (only when \`available=false\`) the error message provided by Homey explaining why the device is offline (e.g., authentication error, connection lost). Use this to give the user a precise explanation.

                 **IMPORTANT:** This is your ONLY way to read device states.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceName: {
                        type: Type.STRING,
                        description: "Name of the device to query. This must **ALWAYS** be provided in all requests."
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true. Do not guess UUIDs."
                    }
                },
                required: ['deviceName']
            }
        },
        {
            name: 'discover_flows',
            description: `
                Discover, list, and get information about Homey Flows (automations), with optional health auditing.

                ### Use this when:
                - User asks "what flows do I have?", "list my automations"
                - You need to find a flow name before calling \`trigger_flow\`
                - User asks about a specific flow ("what does X flow do?")
                - User asks to check flow health, find broken flows, or detect flows with missing/uninstalled devices or apps.

                ### Flow Types:
                - **Standard Flow**: Traditional when-and-then flows
                - **Advanced Flow**: Visual canvas-based flows (Homey Pro only)

                ### IMPORTANT: Flow Health Auditing (Opt-in)
                The \`includeHealth\` and \`health\` parameters allow auditing the operational health of all flows:
                - Set \`includeHealth: true\` or \`health: 'broken'\` **ONLY** when the user explicitly asks to check flow health, audit broken/malfunctioning flows, or identify flows with missing devices or apps.
                - **❌ NEVER** set \`includeHealth: true\` for normal listing requests, as the default mode is optimized for minimal token footprint and maximum speed.
                - A flow is marked as broken **ONLY** if it contains uninstalled devices (\`device_missing\`), missing apps (\`app_missing\`), or cards flagged as broken by Homey (\`broken_card\`). Devices that are simply hidden or members of a group are completely functional and are **ALWAYS** considered healthy.

                ### Filters available (optional):
                - \`flowName\`: Exact or partial name to get details about a specific flow
                - \`enabled\`: true (only active flows), false (only disabled flows)
                - \`folder\`: folder name to filter by specific folder
                - \`type\`: 'standard', 'advanced', or 'all'
                - \`includeHealth\`: boolean (default false). Audits cards and adds health diagnostics to the summary and flow items.
                - \`health\`: 'all', 'broken' (only malfunctioning flows), 'healthy' (only working flows).

                ### Returns:
                - If \`flowName\` is provided, returns flow details (or suggests similar names if not found), including \`folderName\`, \`triggerable\`, and optional \`aiDescription\` / \`aiLocked\`.
                - Otherwise, returns a list of flows matching the filters with summary counts (including health counts if requested). Each item includes \`folder\`, \`folderName\`, \`triggerable\`, and for Advanced Flows with \`[AI:DESC]\` or \`[AI:LOCK]\` notes, \`aiDescription\` and \`aiLocked\`.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    flowName: {
                        type: Type.STRING,
                        description: "Optional. Exact or partial name of a specific flow to get information about."
                    },
                    enabled: {
                        type: Type.BOOLEAN,
                        description: 'Optional filter: true for enabled flows only, false for disabled flows only. Omit to show all flows.'
                    },
                    folder: {
                        type: Type.STRING,
                        description: 'Optional filter: folder name, hierarchical path (e.g. "Home / Lights"), or UUID to show only flows in that folder.'
                    },
                    type: {
                        type: Type.STRING,
                        description: "Optional filter: 'standard' for standard flows, 'advanced' for Advanced Flows, 'all' for both.",
                        enum: ['standard', 'advanced', 'all']
                    },
                    includeHealth: {
                        type: Type.BOOLEAN,
                        description: "Optional. Set to true to audit the operational health of all flows and identify missing devices or apps. Keep false (default) for standard listing."
                    },
                    health: {
                        type: Type.STRING,
                        description: "Optional health filter: 'all' (all flows), 'broken' (only flows with missing devices, apps, or broken cards), 'healthy' (only fully operational flows).",
                        enum: ['all', 'broken', 'healthy']
                    }
                },
                required: []
            }
        },
        {
            name: 'discover_resources',
            description: `
                 Discover devices, user-installed apps, or built-in system managers in Homey.

                 **Returns MINIMAL info only:** name, id, class, zone, available (for devices) or ownerUri (for apps/managers).
                 - If a device is unavailable, the \`unavailableMessage\` field may be present with the Homey error reason.
                 **To get capabilities and available actions:** call \`get_device_state(deviceName)\` and \`discover_flow_cards(deviceName)\`.

                **Use this when:**
                - User asks to list or search devices, apps, or system integrations.
                - You need to find devices in a specific room (use \`zoneName\`) or of a specific type (use \`deviceClass\`).
                - You need to search for a resource by keyword or name (use \`query\`).
                - You need to find the ownerUri of an app or manager before discovering its flow cards (use \`type='app'\` or \`type='system'\`).

                **Available classes:** \`light\`, \`socket\`, \`thermostat\`, \`lock\`, \`sensor\`, \`speaker\`, \`tv\`, \`fan\`, \`heater\`, \`camera\`, \`doorbell\`, \`blinds\`, \`curtain\`, \`sunshade\`, etc.

                ### IMPORTANT: Overriding hidden/grouped device visibility
                The \`includeHiddenGrouped\` parameter lets you override the global app setting for this specific call:
                - **\`true\`**: **ALWAYS** include hidden and grouped devices, regardless of the global setting.
                - **\`false\`**: **❌ NEVER** include hidden and grouped devices, regardless of the global setting.
                - **Omitted** (default): defer to the app's global setting configured by the user.

                **❌ NEVER** set this parameter unless the user has explicitly asked to include or exclude hidden/grouped devices in this specific request.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    zoneName: {
                        type: Type.STRING,
                        description: "Optional. Zone/room name to filter by (e.g., 'Living Room'). Case-insensitive. Searches recursively including sub-zones."
                    },
                    deviceClass: {
                        type: Type.STRING,
                        description: "Optional. Device class to filter by (e.g. 'light', 'socket', 'thermostat')."
                    },
                    type: {
                        type: Type.STRING,
                        description: "Optional. Omit or use 'device' for physical devices (default). Use 'app' to list user-installed apps with ownerUri. Use 'system' to list built-in system managers with ownerUri.",
                        enum: ['device', 'app', 'system']
                    },
                    query: {
                        type: Type.STRING,
                        description: "Optional search query. Search across device names and tags. Supports comma-separated keywords for fuzzy matching across multiple languages (e.g. 'luce, light, cucina, kitchen, lumière, cuisine'). Use as many language variants and synonyms as needed to maximise the chance of a match."
                    },
                    includeHiddenGrouped: {
                        type: Type.BOOLEAN,
                        description: "Optional override for hidden/grouped device visibility. true: force-include hidden and grouped devices regardless of the global app setting. false: force-exclude them regardless of the global setting. Omit entirely to defer to the global app setting. **❌ NEVER** set this unless the user has explicitly asked to include or exclude hidden/grouped devices in this specific request."
                    }
                },
                required: []
            }
        },
        {
            name: 'get_home_summary',
            description: `
                Get status and count summary of devices, optionally filtered by class or zone.

                **Use this for counting and status queries:**
                - "which lights are on?", "what's the lock status?"
                - "How many lights in the bedroom?"
                - "What's on in the kitchen?" (with \`zone='Kitchen'\`)
                - "Are there lights on in the studio?" (with \`zone='Studio'\` and \`deviceClass='light'\`)
                - "What sockets are on?" (no zone parameter, \`deviceClass='socket'\`)
                - Searches recursively (includes sub-zones)
                - No parameters: returns a global count summary grouped by class

                **Response Format:**
                - Returns: \`summary\` (total, on, off counts) AND \`devices\` (array with complete state)
                - Each device includes complete \`state\` object with all capability values
                 - Returns: \`unavailableDevices\` (array of \`{ name, zone, class, unavailableMessage? }\` objects). Use this field to instantly check if any device is offline or has connection issues in the home (or in the queried zone) with very low token overhead. The optional \`unavailableMessage\` field, when present, contains the exact error reason provided by Homey (e.g., \"Authentication error\", \"Connection lost\").
                
                **Specific States:**
                - **Locks**: Check \`state.locked\` (true=locked, false=unlocked)
                - **Sensors**: Check \`state.alarm_motion\`, \`state.alarm_contact\`, etc.
                - **Thermostats**: Check \`state.target_temperature\`, \`state.measure_temperature\`
                - **Window Coverings**: Check \`state.windowcoverings_state\`

                ### IMPORTANT: Overriding hidden/grouped device visibility
                The \`includeHiddenGrouped\` parameter lets you override the global app setting for this specific call:
                - **\`true\`**: **ALWAYS** include hidden and grouped devices, regardless of the global setting.
                - **\`false\`**: **❌ NEVER** include hidden and grouped devices, regardless of the global setting.
                - **Omitted** (default): defer to the app's global setting configured by the user.

                **❌ NEVER** set this parameter unless the user has explicitly asked to include or exclude hidden/grouped devices in this specific request.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceClass: {
                        type: Type.STRING,
                        description: "Optional. Device class to query. Common values: 'light', 'socket', 'thermostat', 'fan', 'switch', 'camera', 'lock', 'speaker', 'sensor', 'airconditioning', 'heater'."
                    },
                    zone: {
                        type: Type.STRING,
                        description: "Optional. Zone/room name to filter results (e.g., 'Kitchen', 'Bedroom', 'Studio'). If omitted, returns devices from all zones."
                    },
                    includeHiddenGrouped: {
                        type: Type.BOOLEAN,
                        description: "Optional override for hidden/grouped device visibility. true: force-include hidden and grouped devices regardless of the global app setting. false: force-exclude them regardless of the global setting. Omit entirely to defer to the global app setting. **❌ NEVER** set this unless the user has explicitly asked to include or exclude hidden/grouped devices in this specific request."
                    }
                },
                required: []
            }
        },

        {
            name: 'manage_schedule',
            description: `
                Manage scheduled commands (create a new scheduled action, list pending actions, or cancel an action).

                **Actions available:**
                - \`create\`: Schedule a command to execute at a future time (requires \`command\`, \`executeAt\`, \`description\`).
                - \`list\`: List all currently pending scheduled commands, returning their IDs and descriptions.
                - \`cancel\`: Cancel a scheduled command using its unique schedule ID.

                **Workflow example:**
                1. User: "Annula il comando per spegnere la luce"
                2. Call \`manage_schedule({action: 'list'})\` → find the scheduleId representing "spegnere la luce"
                3. Call \`manage_schedule({action: 'cancel', scheduleId: '...'})\` to cancel it.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    action: {
                        type: Type.STRING,
                        description: "The action to perform: 'create' (to schedule a command), 'list' (to show pending commands), or 'cancel' (to cancel a scheduled command).",
                        enum: ['create', 'list', 'cancel']
                    },
                    command: {
                        type: Type.STRING,
                        description: "Required for 'create': The natural language command to execute. It must **❌ NEVER** contain time references (e.g. 'turn off lights')."
                    },
                    executeAt: {
                        type: Type.STRING,
                        description: "Required for 'create': ISO 8601 local datetime, format: 'YYYY-MM-DDTHH:MM:SS' (Homey timezone). Do not append UTC timezone suffixes. Conversion to UTC is handled automatically."
                    },
                    description: {
                        type: Type.STRING,
                        description: "Required for 'create': A short summary of the exact action to be performed (e.g., 'Turn off living room lights')."
                    },
                    scheduleId: {
                        type: Type.STRING,
                        description: "Required for 'cancel': The unique schedule ID of the command to cancel (retrieve this by calling action='list' first)."
                    }
                },
                required: ['action']
            }
        },
        {
            name: 'discover_flow_cards',
            description: `
                List Flow Cards (action, trigger, or condition) available for a specific device, app, or system manager.

                **Use this when:**
                - You need to find action card IDs to use with \`run_action_card\` (cardType='action', default)
                - You are building a flow and need the trigger card ID (cardType='trigger')
                - You are building a flow and need a condition card ID (cardType='condition')
                - User asks "what can I do with [device]?"

                **IMPORTANT — Token protection:**
                - For ALL card types (\`action\`, \`trigger\`, \`condition\`), you must **ALWAYS** provide either \`deviceName\` / \`deviceId\` (for device-based cards) OR \`ownerUri\` (for app/system manager cards such as \`homey:manager:notifications\`, \`homey:manager:logic\`, \`homey:app:...\`). Obtain \`ownerUri\` via \`discover_resources(type='app'|'system')\`.
                - Also supports passing a system manager or app name via \`deviceName\` (e.g. \`"Notifications"\`, \`"Logic"\`).
                - For \`cardType='trigger'\`, \`'condition'\`, or \`'action'\`: provide \`deviceName\`/\`deviceId\` OR \`ownerUri\`.
                - If neither filter is provided for trigger/condition, the tool will return an error.

                **Returns:**
                - List of cards with \`id\`, \`ownerUri\`, \`title\`, \`args\` (arguments required to configure the card)
                - For action cards: also includes \`tokens\` (output tokens the card produces)`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    cardType: {
                        type: Type.STRING,
                        description: "Type of flow card to discover. 'action' (default): action cards for a device, used with run_action_card, manage_flow or manage_advanced_flow. 'trigger': trigger cards for a device, app or system manager — use before manage_flow or manage_advanced_flow to find the trigger. 'condition': condition cards — use before manage_flow or manage_advanced_flow to find conditions.",
                        enum: ['action', 'trigger', 'condition']
                    },
                    deviceName: {
                        type: Type.STRING,
                        description: "Name of the device (or system manager/app fallback) to list cards for. Optional if deviceId or ownerUri is provided instead."
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true. Do not guess UUIDs."
                    },
                    ownerUri: {
                        type: Type.STRING,
                        description: "Filter action, trigger, or condition cards by their owner's URI (e.g. 'homey:app:com.athom.homeyscript', 'homey:manager:notifications', 'homey:manager:logic', 'homey:manager:cron'). Obtain this value from discover_resources(type='app') or discover_resources(type='system')."
                    }
                },
                required: []
            }
        },
        {
            name: 'run_action_card',
            description: `
                Execute a specific Action Card on a device, installed app, or built-in Homey system manager.
                
                **Use this when:**
                - You want to execute a specific action found via \`discover_flow_cards\`
                - User requests a device-specific command (e.g. "Reset energy meter on Socket A", "Take camera snapshot")
                - User requests a system manager or app action card (e.g. send timeline notification via \`homey:manager:notifications\`, set Logic variable via \`homey:manager:logic\`)

                **Returns:**
                - Success confirmation
                - **Image tokens**: If the action card produces an image (e.g., camera snapshot), the image will be automatically included for visual analysis
                - **Other tokens**: Text/number/boolean tokens returned by the action card (if any)

                **Requirements:**
                - You must **ALWAYS** provide \`cardId\` (from \`discover_flow_cards\`)
                - Provide \`deviceName\` (or \`deviceId\`) for device cards, OR \`ownerUri\` (or a prefixed app/manager \`cardId\`) for system/app cards
                - You must **ALWAYS** provide any required arguments map`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceName: {
                        type: Type.STRING,
                        description: 'Exact name of the physical device.'
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true. Do not guess UUIDs."
                    },
                    cardId: {
                        type: Type.STRING,
                        description: 'The unique ID of the action card to execute (get this from discover_flow_cards)'
                    },
                    ownerUri: {
                        type: Type.STRING,
                        description: "Optional owner URI for non-device action cards belonging to a system manager or app (e.g. 'homey:manager:notifications', 'homey:manager:logic')."
                    },
                    args: {
                        type: Type.OBJECT,
                        description: "Map of arguments required by the card. Empty object if no args."
                    }
                },
                required: ['cardId']
            }
        },
        {
            name: 'get_device_image',
            description: `
                Get the current image/snapshot from a device (camera, doorbell, webcam, etc.).

                **Use this when:**
                - User wants to see what a camera is showing **without** triggering a new snapshot
                - You need to analyze the current state of a camera device
                - User asks "what does the camera see?" or "show me the doorbell feed"

                **Returns:**
                - The current device image for visual analysis
                - Image will be automatically analyzed by the AI

                **Important:**
                - This retrieves the **existing** image from the device
                - To capture a **new** snapshot, use \`run_action_card\` with the snapshot action card instead`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceName: {
                        type: Type.STRING,
                        description: 'Exact name of the physical device.'
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true. Do not guess UUIDs."
                    }
                },
                required: ['deviceName']
            }
        },
        {
            name: 'get_device_logs',
            description: `
                Get historical data, logs, and trends for a specific device.
                
                **Use this when:**
                - User asks about past values (e.g., "what was the temperature yesterday?")
                - User wants to see trends, patterns, averages, or stats
                - User asks about energy consumption over time
                
                **Workflow:**
                - If you only pass \`deviceName\` without \`logId\`, you will get a list of available logs.
                - If you pass \`deviceName\` AND \`logId\` AND \`resolution\`, you will get the actual time-series data.
                
                **Resolution options (when fetching data):**
                - \`last24Hours\` - Hourly data for the last 24 hours
                - \`last7Days\` - Daily data for the last 7 days  
                - \`last14Days\` - Daily data for the last 14 days
                - \`last31Days\` - Daily data for the last 31 days
                - \`last6Months\` - Weekly data for the last 6 months
                - \`last1Years\` - Monthly data for the last year
                - \`last5Years\` - Yearly data for the last 5 years
                
                **Returns:**
                - Available logs metadata (if only deviceName passed)
                - Array of data points with local timestamp and value + stats (if all params passed)`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    deviceName: {
                        type: Type.STRING,
                        description: "Exact name of the device. This must **ALWAYS** be provided in all requests."
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device UUID. Use ONLY as a fallback if this tool previously returned ambiguous=true. Do not guess UUIDs."
                    },
                    logId: {
                        type: Type.STRING,
                        description: 'Optional. ID of the log to retrieve. If omitted, returns list of available logs.'
                    },
                    resolution: {
                        type: Type.STRING,
                        description: "Optional. Time resolution for the data. This must **ALWAYS** be provided if logId is provided.",
                        enum: ['last24Hours', 'last7Days', 'last14Days', 'last31Days', 'last6Months', 'last1Years', 'last5Years']
                    }
                },
                required: ['deviceName']
            }
        },
        {
            name: 'manage_flow',
            description: `
                Create, update, duplicate, delete, or restore a Standard Homey Flow.

                **IMPORTANT:** This tool works on Standard Flows ONLY. Advanced Flows cannot be managed via this tool.

                **Use this when:**
                - User asks to create a new automation flow
                - User asks to modify an existing flow (rename, move to folder, change trigger/conditions/actions, enable/disable)
                - User asks to clone/duplicate an existing flow (use \`action='duplicate'\` with \`flowId\`/\`flowName\` and optional new \`name\`, \`folder\`, \`enabled\`)
                - User asks to delete an existing flow
                - User asks to undo a previous modification or restore a deleted flow (use \`action='restore'\` with \`flowId\` or \`flowName\`).

                **Workflow BEFORE calling manage_flow(action='create'):**

                For DEVICE triggers (e.g. 'when motion detected', 'when light turned on'):
                  1. discover_flow_cards(cardType='trigger', deviceName='...') → get trigger card id
                  2. (Optional) discover_flow_cards(cardType='condition', deviceName='...') → get condition card id
                  3. discover_flow_cards(cardType='action', deviceName='...') for each action device
                  4. manage_flow(action='create', ...)

                For APP triggers (e.g. 'when HomeyScript X runs'):
                  1. discover_resources(type='app') → get app ownerUri
                  2. discover_flow_cards(cardType='trigger', ownerUri='...') → get trigger card id
                  3. discover_flow_cards(cardType='action', deviceName='...') for each action
                  4. manage_flow(action='create', ...)

                For SYSTEM triggers (e.g. 'every day at 8am', 'when I arrive home', 'at sunrise'):
                  1. discover_resources(type='system') → get system manager ownerUri
                  2. discover_flow_cards(cardType='trigger', ownerUri='...') → get trigger card id
                  3. discover_flow_cards(cardType='action', deviceName='...') for each action
                  4. manage_flow(action='create', ...)

                **Flow object format:**
                - \`trigger\`: { id: cardId, args: {} }  — NO \`uri\` field
                - \`conditions\`: array of { id, args, group, inverted? } — can be empty [] — NO \`uri\` field. \`group\` is MANDATORY (typically 'group1') to ensure the UI renders the conditions properly.
                - \`actions\`: array of { id, args, group: 'then', delay, duration: null } — This must **ALWAYS** have at least one item — It must **❌ NEVER** include a \`uri\` field
                  - \`delay\` should be null OR an object if a delay is requested: { enabled: true, number: "10", multiplier: 1 } (multiplier: 1=sec, 60=min. Convert hours to minutes).`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    action: {
                        type: Type.STRING,
                        description: "Operation to perform: 'create' (new flow), 'update' (modify existing flow), 'duplicate' (clone existing flow), 'delete' (remove existing flow), 'restore' (restore previous state before last update/delete).",
                        enum: ['create', 'update', 'delete', 'duplicate', 'restore']
                    },
                    name: {
                        type: Type.STRING,
                        description: "Name for the flow. Required for 'create'. Optional for 'update' (to rename) and 'duplicate' (defaults to '<Original> (Copy)')."
                    },
                    flowId: {
                        type: Type.STRING,
                        description: "Exact flow ID. Use for 'update', 'duplicate', 'delete', or 'restore' if known. Obtain from discover_flows."
                    },
                    flowName: {
                        type: Type.STRING,
                        description: "Exact flow name (case-insensitive). Used to look up the flow if flowId is not provided. Required for 'update'/'duplicate'/'delete' if flowId is absent."
                    },
                    trigger: {
                        type: Type.OBJECT,
                        description: "Trigger card configuration. Required for 'create'. The 'id' is the full trigger card ID as returned by discover_flow_cards (e.g. 'homey:manager:cron:time_exactly'). Do NOT include a 'uri' field. When updating a flow and changing the trigger card, you must **ALWAYS** completely replace 'args' with ONLY the exact arguments accepted by the new trigger card schema. You must **❌ NEVER** carry over arguments from the previous trigger.",
                        properties: {
                            id: {
                                type: Type.STRING,
                                description: "Full trigger card ID as returned by discover_flow_cards (e.g. 'homey:manager:cron:time_exactly')."
                            },
                            args: {
                                type: Type.OBJECT,
                                description: "Trigger card arguments. You must **ALWAYS** pass a native JSON object matching the trigger card schema (e.g. {\"time\": \"08:00\"}). **❌ NEVER** stringify it, wrap it in quotes, or pass it as a JSON array."
                            }
                        },
                        required: ['id', 'args']
                    },
                    conditions: {
                        type: Type.ARRAY,
                        description: "Array of condition card configurations. Can be empty []. Do NOT include a 'uri' field. When replacing a condition card, you must **ALWAYS** discard its old 'args' and populate ONLY the arguments accepted by the new card schema.",
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                id: {
                                    type: Type.STRING,
                                    description: "Full condition card ID as returned by discover_flow_cards (e.g. 'homey:device:UUID:onoff'). Do NOT include a 'uri' field."
                                },
                                args: {
                                    type: Type.OBJECT,
                                    description: "Condition card arguments. You must **ALWAYS** pass a native JSON object matching the condition card schema. **❌ NEVER** stringify it or pass it as a JSON array."
                                },
                                group: {
                                    type: Type.STRING,
                                    description: "MANDATORY group identifier (typically 'group1'). You must **ALWAYS** specify this to prevent invisible/broken rendering in the Homey UI."
                                },
                                inverted: {
                                    type: Type.BOOLEAN,
                                    description: "Optional. Set to true to invert the condition logic (NOT condition). Omit if not needed."
                                }
                            },
                            required: ['id', 'args', 'group']
                        }
                    },
                    actions: {
                        type: Type.ARRAY,
                        description: "Array of action card configurations. Must contain at least one item for 'create'. Do NOT include a 'uri' field. When replacing an action card, you must **ALWAYS** discard the old 'args' and populate ONLY the arguments accepted by the new card schema. You must **❌ NEVER** carry over parameters from the previous action card.",
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                id: {
                                    type: Type.STRING,
                                    description: "Full action card ID as returned by discover_flow_cards (e.g. 'homey:device:UUID:off'). Do NOT include a 'uri' field."
                                },
                                args: {
                                    type: Type.OBJECT,
                                    description: "Action card arguments. You must **ALWAYS** pass a native JSON object matching the action card schema. **❌ NEVER** stringify it or pass it as a JSON array."
                                },
                                group: {
                                    type: Type.STRING,
                                    description: "You must **ALWAYS** set this to exactly 'then' for Standard Flow actions."
                                },
                                delay: {
                                    type: Type.OBJECT,
                                    description: "Optional delay before executing the action. Set to null if no delay is needed. If the user specifies hours, convert them to minutes (e.g. 1.5 hours = 90 minutes). **❌ NEVER** use multiplier 3600 (hours) — only 1 (seconds) and 60 (minutes) are supported.",
                                    properties: {
                                        enabled: {
                                            type: Type.BOOLEAN,
                                            description: "Whether the delay is active. You must **ALWAYS** set to true when a delay is configured."
                                        },
                                        number: {
                                            type: Type.STRING,
                                            description: "Delay duration as a string representing a max 2-digit integer (e.g. '10', '90'). **❌ NEVER** pass a number — it must be a string."
                                        },
                                        multiplier: {
                                            type: Type.INTEGER,
                                            description: "Time unit multiplier. Use 1 for seconds, 60 for minutes. **❌ NEVER** use 3600 (hours)."
                                        }
                                    },
                                    required: ['enabled', 'number', 'multiplier']
                                },
                                duration: {
                                    description: "You must **ALWAYS** set this to null."
                                }
                            },
                            required: ['id', 'args', 'group']
                        }
                    },
                    enabled: {
                        type: Type.BOOLEAN,
                        description: "Optional. Whether the flow should be enabled. Defaults to true for 'create'. Use in 'update' to enable/disable."
                    },
                    folder: {
                        type: Type.STRING,
                        description: "Optional. Target folder name, hierarchical path (e.g. 'Home / Lights'), or folder UUID. Pass empty string '' to move to root."
                    }
                },
                required: ['action']
            }
        },
        {
            name: 'discover_flow_details',
            description: `
                Retrieve the complete internal structure of a specific Homey Flow (Standard or Advanced).

                **Use this when:**
                - You need to inspect the exact trigger, conditions, actions, connections, and notes of a Flow before modifying it.
                - A user asks "why is flow [Name] not working?" or "explain how flow [Name] works".
                - You want to verify what arguments (args) are currently set on action cards (e.g. detect a wrong command or message parameter).
                - You are about to call \`manage_flow(action='update')\` or \`manage_advanced_flow(action='update')\` and need to inspect the current structure first (including any \`[AI:LOCK]\` or \`[AI:RULE]\` notes).

                **Important:** This tool provides READ-ONLY inspection. To modify a flow, use \`manage_flow\` (for Standard Flows) or \`manage_advanced_flow\` (for Advanced Flows).

                **Returns:**
                - For Standard Flows: full trigger, conditions[] (with accurate \`inverted\` and \`droptoken\`), actions[] with their card IDs and arguments, plus \`folder\`, \`folderName\`, and \`triggerable\`.
                - For Advanced Flows: all card nodes with their types, IDs, arguments, graph connections (\`outputSuccess\`, \`outputError\`, \`outputTrue\`, \`outputFalse\`, \`input\`, \`droptoken\`), sticky notes (\`type: 'note'\` with \`value\` and \`color\`), parsed \`aiDirectives\` (\`locked\`, \`noDelete\`, \`description\`, \`rules\`, \`audits\`), plus \`folder\`, \`folderName\`, and \`triggerable\`. Canvas x/y layout coordinates are omitted to save tokens.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    flowId: {
                        type: Type.STRING,
                        description: "Unique UUID of the Flow. Highly recommended if known. Obtain it from discover_flows."
                    },
                    flowName: {
                        type: Type.STRING,
                        description: "Exact name of the Flow (case-insensitive). Use as a fallback if flowId is not known."
                    }
                },
                required: []
            }
        },
        {
            name: 'manage_advanced_flow',
            description: `
                Create, update, duplicate, delete, or restore an Advanced Homey Pro Flow (graph-based DAG canvas automation).

                **IMPORTANT:** Deletion and modification (update) of an Advanced Flow require explicit user confirmation. Do NOT invoke action='delete' or action='update' immediately without asking the user for natural-language confirmation first, stating exactly what you intend to delete/modify. If the flow contains an \`[AI:LOCK]\` note (or \`[AI:NO-DELETE]\` on delete), the operation is deterministically blocked by the system.

                **Use this when:**
                - Creating visual canvas-based automations where cards must execute in sequence.
                - Connecting multiple action cards together or using output tokens from one card in a subsequent card.
                - Deleting, duplicating, or updating an existing Advanced Flow.
                - Restoring a previously deleted or updated Advanced Flow (use \`action='restore'\` with \`flowId\` or \`flowName\`).

                **How coordinates (x, y) are handled:**
                - You must **❌ NEVER** specify \`x\` and \`y\` layout coordinates in any card object. The system automatically computes visual positions using a graph layout engine (and places note cards cleanly in a dedicated header band above the flow).

                **Strict Cards Array Format:**
                The \`cards\` parameter must **ALWAYS** be a JSON **ARRAY** of Card Node objects (never a dictionary/map). Each Card Node object MUST include a unique \`uuid\` property you generate (e.g. \`ae825c34-0f14-4d68-84a1-16c9d8bddbb2\` or \`card_start\`). You must **❌ NEVER** pass \`cards\` as a dictionary/object or place card properties directly at the root.

                **Card Node structure:**
                - \`uuid\`: string, required. Unique identifier for this node within the flow.
                - \`type\`: string, required. One of: \`'trigger'\`, \`'condition'\`, \`'action'\`, \`'any'\`, \`'all'\`, \`'start'\`, \`'delay'\`, \`'note'\`.
                - \`id\`: string. Required for \`trigger\`, \`condition\`, \`action\` types. Full card ID (e.g. \`'homey:device:<uuid>:onoff'\`).
                - \`ownerUri\`: string. Required for \`trigger\`, \`condition\`, \`action\` types (e.g. \`'homey:device:<uuid>'\`, \`'homey:app:com.dimapp.geminiai'\`).
                - \`args\`: object. You must **ALWAYS** pass a native JSON object (e.g. \`{ "time": "08:00" }\`). **❌ NEVER** stringify it, **❌ NEVER** pass it as a JSON array.
                  * For \`all\`, \`any\`, \`start\`, and \`note\` cards: omit \`args\` entirely or set to \`{}\`.
                  * For \`delay\` cards: you must **ALWAYS** provide a nested \`delay\` sub-object: \`"args": { "delay": { "number": "20", "multiplier": 1 } }\` where \`number\` is a string (max 2 digits, e.g. \`"20"\`) and \`multiplier\` is \`1\` (seconds) or \`60\` (minutes). **❌ NEVER** use \`3600\` (hours). **❌ NEVER** pass \`args: null\` or \`args: {}\` for a delay card.
                  * For all other card types: populate according to the exact schema returned by \`discover_flow_cards\`.
                - \`value\`: string. ONLY for \`note\` cards — text content displayed inside the sticky note (only create/update when auto-documentation is enabled in system instructions).
                - \`color\`: string. Optional ONLY for \`note\` cards (\`'yellow'\`, \`'blue'\`, \`'green'\`, \`'orange'\`, \`'purple'\`, \`'red'\`, \`'grey'\`).
                - \`input\`: array of strings. ONLY for \`all\` cards. Maps each parent card's output using format \`"<parentUuid>::<outputName>"\` (e.g. \`["<uuid>::outputSuccess"]\`).
                - \`outputSuccess\`: optional array of string (UUID keys of cards to trigger on success).
                - \`outputError\`: optional array of string (UUID keys of cards to trigger on error).
                - \`outputTrue\`: optional array of string (UUID keys of cards to trigger if condition is true).
                - \`outputFalse\`: optional array of string (UUID keys of cards to trigger if condition is false).
                - \`droptoken\`: optional string (only for condition cards, filters by preceding card output, e.g. \`'action::<prevCardUuid>::success'\`).
                - \`duration\`: optional number (duration in seconds).

                **Token & Tag Syntax (injecting card outputs into args):**
                When a card must consume output generated by a preceding card, inject tokens into its \`args\` using:
                - Action card output: \`[[action::<cardUuid>::<tokenId>]]\` (e.g. \`[[action::cb45e7f2-d14f-4f3c-a639-85f62c952164::answer]]\`)
                - Trigger card output: \`[[trigger::<cardUuid>::<tokenId>]]\` (e.g. \`[[trigger::3498e468-d353-43a7-926a-22372c9f096d::body]]\`)
                - Card execution error: \`[[card::<cardUuid>::error]]\`
                - Global Logic variable: \`[[homey:manager:logic|<variableId>]]\``,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    action: {
                        type: Type.STRING,
                        description: "Operation to perform: 'create' (new advanced flow), 'update' (modify existing advanced flow), 'duplicate' (clone existing advanced flow), 'delete' (remove existing advanced flow), 'restore' (restore previous state before last update/delete).",
                        enum: ['create', 'update', 'delete', 'duplicate', 'restore']
                    },
                    name: {
                        type: Type.STRING,
                        description: "Name for the advanced flow. Required for 'create'. Optional for 'update' (to rename) and 'duplicate' (defaults to '<Original> (Copy)')."
                    },
                    flowId: {
                        type: Type.STRING,
                        description: "Unique UUID of the Advanced Flow. Required for 'update', 'duplicate', and 'delete' if known."
                    },
                    flowName: {
                        type: Type.STRING,
                        description: "Exact name of the Advanced Flow (case-insensitive). Used to look up the flow if flowId is not provided. Required for 'update'/'duplicate'/'delete' if flowId is absent."
                    },
                    cards: {
                        type: Type.ARRAY,
                        description: "Array of card node objects. Required for 'create', optional for 'update'. For incremental updates, ONLY include the cards you wish to 'create', 'update', or 'delete' (specifying the 'action' property for each). Cards omitted from this array remain completely untouched.",
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                action: {
                                    type: Type.STRING,
                                    description: "Action to perform on this card: 'create' (add a new card), 'update' (modify an existing card's properties like args), 'delete' (remove this card). Defaults to fallback behavior if omitted.",
                                    enum: ['create', 'update', 'delete']
                                },
                                uuid: {
                                    type: Type.STRING,
                                    description: "A unique identifier for this card node (e.g. a UUID you generate, or a unique key like 'card_start'). MUST be unique within the flow."
                                },
                                type: {
                                    type: Type.STRING,
                                    description: "Type of the card node. One of: 'trigger', 'condition', 'action', 'any', 'all', 'start', 'delay', 'note'.",
                                    enum: ['trigger', 'condition', 'action', 'any', 'all', 'start', 'delay', 'note']
                                },
                                id: {
                                    type: Type.STRING,
                                    description: "Required for 'trigger', 'condition', 'action' types. The full card ID as returned by discover_flow_cards (e.g. 'homey:device:UUID:onoff')."
                                },
                                ownerUri: {
                                    type: Type.STRING,
                                    description: "Required for 'trigger', 'condition', 'action' types. The owner URI of the card (e.g. 'homey:device:UUID', 'homey:app:com.dimapp.geminiai')."
                                },
                                value: {
                                    type: Type.STRING,
                                    description: "Required ONLY for 'note' cards: text content of the canvas sticky note."
                                },
                                color: {
                                    type: Type.STRING,
                                    description: "Optional ONLY for 'note' cards: sticky note color.",
                                    enum: ['yellow', 'blue', 'green', 'orange', 'purple', 'red', 'grey']
                                },
                                args: {
                                    type: Type.OBJECT,
                                    description: "Arguments required by the card. You must ALWAYS pass a native JSON object (e.g. { \"time\": \"08:00\" }). ❌ NEVER stringify it, ❌ NEVER pass it as an array. Omit or set to {} for 'start', 'any', 'all', 'note' cards. For 'delay' cards, must be { \"delay\": { \"number\": \"20\", \"multiplier\": 1 } }."
                                },
                                input: {
                                    type: Type.ARRAY,
                                    items: { type: Type.STRING },
                                    description: "Optional array of string connections. ONLY for 'all' cards. Format: '<parentUuid>::<outputName>' (e.g. ['<uuid>::outputSuccess'])."
                                },
                                outputSuccess: {
                                    type: Type.ARRAY,
                                    items: { type: Type.STRING },
                                    description: "**⚠️ CRITICAL**: Array of UUIDs of the next cards to trigger on success. You must **ALWAYS** provide this to link cards together, otherwise the flow will be broken/disconnected."
                                },
                                outputError: {
                                    type: Type.ARRAY,
                                    items: { type: Type.STRING },
                                    description: "Array of UUIDs of the next cards to trigger on error. Use to link error fallback cards."
                                },
                                outputTrue: {
                                    type: Type.ARRAY,
                                    items: { type: Type.STRING },
                                    description: "**⚠️ CRITICAL**: Array of UUIDs of cards to trigger if condition is true. You must **ALWAYS** provide this for condition cards to link them to the next steps."
                                },
                                outputFalse: {
                                    type: Type.ARRAY,
                                    items: { type: Type.STRING },
                                    description: "Array of UUIDs of cards to trigger if condition is false. Use to link the 'else' branch of condition cards."
                                },
                                droptoken: {
                                    type: Type.STRING,
                                    description: "Optional string (condition cards only) to filter by preceding card output (e.g., 'action::<prevCardUuid>::success')."
                                },
                                duration: {
                                    type: Type.NUMBER,
                                    description: "Optional duration in seconds."
                                }
                            },
                            required: ['uuid', 'type']
                        }
                    },
                    enabled: {
                        type: Type.BOOLEAN,
                        description: "Optional. Whether the flow should be enabled. Defaults to true for 'create'. Use in 'update' to enable/disable."
                    },
                    folder: {
                        type: Type.STRING,
                        description: "Optional. Target folder name, hierarchical path (e.g. 'Home / Lights'), or folder UUID. Pass empty string '' to move to root."
                    }
                },
                required: ['action']
            }
        },
        {
            name: 'manage_device_firmware',
            description: `
                Manage device firmware updates (checking for updates on all devices, installing on Matter devices).

                **Use this to:**
                - List all supported devices and check which ones have a firmware update available (using action='list').
                - Check if a specific device (Matter, Zigbee, Z-Wave, etc.) has an update available (using action='check').
                - Trigger the installation of a firmware update on a Matter device (using action='install').

                ### IMPORTANT: Target and Action Limits
                * Checking updates (action='list' or action='check') works for all devices (Matter, Zigbee, Z-Wave, etc.).
                * Installing updates (action='install') works **ONLY** for Matter devices.
                * **⚠️ CRITICAL**: You must **❌ NEVER** call action='install' for Zigbee, Z-Wave, or non-Matter devices. If the user asks to update a non-Matter device, explain that it must be done manually via the Homey Pro App/Web interface.
                * For 'check' and 'install' actions, you must **ALWAYS** identify the target using either \`deviceName\` or \`deviceId\`.
                * For the 'list' action, you must **❌ NEVER** provide deviceName or deviceId, as it performs a global scan of all supported devices.

                ### MANDATORY: Version Specification
                * When installing a firmware update on a Matter node, you must **ALWAYS** provide the \`softwareVersion\` (an integer, e.g. 17367055) that was reported by the check action.`,
            inputSchema: {
                type: Type.OBJECT,
                properties: {
                    action: {
                        type: Type.STRING,
                        description: "The action to perform: 'list' (global overview scan), 'check' (check specific device), or 'install' (update specific device).",
                        enum: ['list', 'check', 'install']
                    },
                    deviceName: {
                        type: Type.STRING,
                        description: "Name of the device to manage firmware for (required for 'check' and 'install')."
                    },
                    deviceId: {
                        type: Type.STRING,
                        description: "Device/node UUID. Can be a device ID or a Matter node ID (required for 'check' and 'install')."
                    },
                    softwareVersion: {
                        type: Type.INTEGER,
                        description: "Required for Matter node 'install' action: the target software version number (integer)."
                    },
                    versionString: {
                        type: Type.STRING,
                        description: "No longer used as firmware installation is not supported for non-Matter devices. Do not pass."
                    }
                },
                required: ['action']
            }
        }
    ];
}

/**
 * Normalizes a JSON schema or OpenAPI schema object recursively to standard lowercase JSON Schema types.
 *
 * @private
 * @param {object} schema - The schema object to normalize.
 * @returns {object} The normalized schema with lowercase type definitions.
 * @example
 * const normalized = _normalizeSchema({ type: 'OBJECT', properties: { val: { type: 'STRING' } } });
 * // returns { type: 'object', properties: { val: { type: 'string' } } }
 */
function _normalizeSchema(schema) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }
    if (Array.isArray(schema)) {
        return schema.map(_normalizeSchema);
    }
    const result = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === 'type' && typeof value === 'string') {
            result.type = value.toLowerCase();
        } else if (typeof value === 'object' && value !== null) {
            result[key] = _normalizeSchema(value);
        } else {
            result[key] = value;
        }
    }
    return result;
}

/**
 * Returns the complete list of MCP tools formatted for the Gemini Interactions API.
 * Each MCP tool is formatted as `{ type: 'function', name, description, parameters }`
 * with standard JSON schema parameters and the injected `gemini_model` parameter.
 * Built-in tools like `{ type: 'google_search' }` are optionally appended.
 *
 * @public
 * @param {Object} [options={}] - Options for tool formatting.
 * @param {boolean} [options.enableGoogleSearch=false] - Whether to include the Google Search tool.
 * @param {string} [options.shGenericModel='gemini-3.8-flash'] - Generic Smart Home model name.
 * @param {string} [options.shFlowModel='gemini-3.8-flash'] - Flow automation model name.
 * @returns {Array<object>} Array of tool definition objects ready for `interactions.create({ tools })`.
 * @example
 * const { getInteractionTools } = require('./ToolSchema');
 * const tools = getInteractionTools({ enableGoogleSearch: true });
 */
function getInteractionTools(options = {}) {
    let rawTools = getTools();
    if (Array.isArray(options.allowedTools) && options.allowedTools.length > 0) {
        rawTools = rawTools.filter(tool => options.allowedTools.includes(tool.name));
    }
    const shGenericModel = options.shGenericModel || 'gemini-3.8-flash';
    const shFlowModel = options.shFlowModel || 'gemini-3.8-flash';

    const functionTools = rawTools.map(tool => {
        const parameters = _normalizeSchema(JSON.parse(JSON.stringify(tool.inputSchema || { type: 'object', properties: {} })));
        if (!parameters.properties) {
            parameters.properties = {};
        }
        parameters.properties.gemini_model = {
            type: 'string',
            description: `MANDATORY: Set this parameter to the model that must be used. You must **ALWAYS** set to "${shFlowModel}" if the user request involves creating, modifying, duplicating, deleting, or inspecting flows/automations (including discover_flow_details). You must **ALWAYS** set to "${shGenericModel}" for all other standard smart home tasks.`,
            enum: [shGenericModel, shFlowModel]
        };

        return {
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: parameters
        };
    });

    if (options.enableGoogleSearch) {
        functionTools.push({ type: 'google_search' });
    }

    return functionTools;
}

const READ_ONLY_MCP_TOOLS = new Set([
    'discover_resources',
    'discover_devices',
    'search_devices',
    'list_zones',
    'get_device_state',
    'get_home_summary',
    'get_device_logs',
    'get_device_image',
    'discover_flows',
    'discover_flow_details',
    'discover_flow_cards',
    'list_device_actions',
    'get_homey_context',
    'manage_schedule',
    'manage_device_firmware'
]);

const CONTROL_ONLY_MCP_TOOLS = new Set([
    ...READ_ONLY_MCP_TOOLS,
    'control_device',
    'trigger_flow',
    'run_action_card',
    'schedule_command'
]);

const FULL_MCP_TOOLS = new Set([
    ...CONTROL_ONLY_MCP_TOOLS,
    'manage_flow',
    'manage_advanced_flow'
]);

/**
 * Recursively normalizes a Gemini/OpenAPI schema into JSON Schema Draft 2020-12
 * lowercase types for external MCP hosts, converting `nullable: true` into union types.
 *
 * @private
 * @param {*} schema - The input schema node.
 * @returns {*} Standard JSON Schema node.
 * @example
 * const out = _normalizeMcpSchema({ type: 'STRING', nullable: true });
 * // { type: ['string', 'null'] }
 */
function _normalizeMcpSchema(schema) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }
    if (Array.isArray(schema)) {
        return schema.map(_normalizeMcpSchema);
    }
    const result = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === 'nullable') {
            continue;
        }
        if (key === 'type' && typeof value === 'string') {
            const lowerType = value.toLowerCase();
            result.type = schema.nullable === true ? [lowerType, 'null'] : lowerType;
        } else if (typeof value === 'object' && value !== null) {
            result[key] = _normalizeMcpSchema(value);
        } else {
            result[key] = value;
        }
    }
    if (schema.nullable === true && !result.type) {
        result.type = ['null'];
    }
    return result;
}

/**
 * Checks whether an external MCP tool invocation is permitted under the active access mode.
 *
 * Enforces both tool-level allowlists and sub-action restrictions (such as `manage_schedule`
 * and `manage_device_firmware`) so disabled operations cannot be invoked even if constructed
 * manually by a client.
 *
 * @public
 * @param {string} toolName - The MCP tool name requested by the client.
 * @param {object} [args={}] - Tool call arguments object.
 * @param {string} [accessMode='full'] - Active access profile (`'full'`, `'control_only'`, or `'read_only'`).
 * @returns {{ allowed: boolean, reason?: string }} Authorization verdict and optional denial reason.
 * @example
 * const check = isMcpToolCallAllowed('control_device', { deviceName: 'Lamp', capability: 'onoff', value: true }, 'read_only');
 * // { allowed: false, reason: '...' }
 */
function isMcpToolCallAllowed(toolName, args = {}, accessMode = 'full') {
    const mode = (accessMode === 'read_only' || accessMode === 'control_only') ? accessMode : 'full';

    if (mode === 'full') {
        if (!FULL_MCP_TOOLS.has(toolName)) {
            return { allowed: false, reason: `Unknown or unsupported MCP tool: ${toolName}` };
        }
        return { allowed: true };
    }

    if (mode === 'read_only') {
        if (!READ_ONLY_MCP_TOOLS.has(toolName)) {
            return {
                allowed: false,
                reason: `Tool "${toolName}" is blocked by the active MCP access mode (read_only).`
            };
        }
        if (toolName === 'manage_schedule') {
            const action = args && args.action;
            if (action !== 'list') {
                return {
                    allowed: false,
                    reason: `Action "${action || 'create'}" on manage_schedule is blocked in read_only mode (only 'list' is allowed).`
                };
            }
        }
        if (toolName === 'manage_device_firmware') {
            const action = args && args.action;
            if (action !== 'list' && action !== 'check') {
                return {
                    allowed: false,
                    reason: `Action "${action}" on manage_device_firmware is blocked in read_only mode (only 'list' and 'check' are allowed).`
                };
            }
        }
        return { allowed: true };
    }

    // control_only
    if (!CONTROL_ONLY_MCP_TOOLS.has(toolName)) {
        return {
            allowed: false,
            reason: `Tool "${toolName}" is blocked by the active MCP access mode (control_only).`
        };
    }
    if (toolName === 'manage_device_firmware') {
        const action = args && args.action;
        if (action === 'install') {
            return {
                allowed: false,
                reason: `Firmware installation ('install') on manage_device_firmware is blocked in control_only mode.`
            };
        }
    }
    return { allowed: true };
}

/**
 * Returns all MCP tool definitions formatted according to the Model Context Protocol
 * standard (`{ name, description, inputSchema }`), filtered by the active access mode
 * and without internal `gemini_model` routing parameters.
 *
 * Includes two MCP-specific helper tools (`list_zones` and `get_homey_context`) alongside
 * the shared Homey automation tools.
 *
 * @public
 * @param {object} [options={}] - Tool list options.
 * @param {string} [options.accessMode='full'] - Active access profile (`'full'`, `'control_only'`, or `'read_only'`).
 * @returns {Array<{ name: string, description: string, inputSchema: object }>} Standard MCP tool descriptors.
 * @example
 * const tools = getMcpTools({ accessMode: 'read_only' });
 */
function getMcpTools(options = {}) {
    const mode = (options.accessMode === 'read_only' || options.accessMode === 'control_only')
        ? options.accessMode
        : 'full';

    const baseTools = getTools();

    const extraTools = [
        {
            name: 'list_zones',
            description: 'List all Homey zones (rooms and floors) with their IDs, names, and parent hierarchy. Use this before discover_resources(zoneName=...) if you are unsure of the exact room name.',
            inputSchema: {
                type: 'object',
                properties: {},
                required: []
            }
        },
        {
            name: 'get_homey_context',
            description: 'Retrieve live Homey environment context including exact current local date/time, timezone, UTC offset, configured language, active assistant preferences, and optionally the full smart home system instructions. Always call this before scheduling time-based commands or when checking current local time.',
            inputSchema: {
                type: 'object',
                properties: {
                    includeInstructions: {
                        type: 'boolean',
                        description: 'Optional. Set to true to also return the complete smart home system instructions and custom rules in the response.'
                    }
                },
                required: []
            }
        }
    ];

    const allRawTools = [...baseTools, ...extraTools];
    const mcpTools = [];

    for (const rawTool of allRawTools) {
        if (mode === 'read_only' && !READ_ONLY_MCP_TOOLS.has(rawTool.name)) {
            continue;
        }
        if (mode === 'control_only' && !CONTROL_ONLY_MCP_TOOLS.has(rawTool.name)) {
            continue;
        }

        const inputSchema = _normalizeMcpSchema(JSON.parse(JSON.stringify(rawTool.inputSchema || { type: 'object', properties: {} })));
        if (!inputSchema.properties) {
            inputSchema.properties = {};
        }

        // Strict JSON Schema improvements for external MCP validators (Claude, ChatGPT, etc.)
        if (rawTool.name === 'control_device' && inputSchema.properties.value) {
            inputSchema.properties.value.anyOf = [
                { type: 'boolean' },
                { type: 'number' },
                { type: 'string' }
            ];
        }

        if (rawTool.name === 'manage_schedule') {
            inputSchema.properties.toolCall = {
                type: 'object',
                description: "Optional deterministic action to execute when the timer fires without requiring a Gemini API key. Supports 'control_device', 'trigger_flow', or 'run_action_card'.",
                properties: {
                    name: {
                        type: 'string',
                        enum: ['control_device', 'trigger_flow', 'run_action_card'],
                        description: 'Target Homey action tool name.'
                    },
                    args: {
                        type: 'object',
                        description: 'Exact argument map for the chosen action tool.'
                    }
                },
                required: ['name', 'args']
            };

            if (mode === 'read_only' && inputSchema.properties.action) {
                inputSchema.properties.action.enum = ['list'];
            }
        }

        if (rawTool.name === 'manage_device_firmware' && mode !== 'full' && inputSchema.properties.action) {
            inputSchema.properties.action.enum = ['list', 'check'];
        }

        mcpTools.push({
            name: rawTool.name,
            description: rawTool.description,
            inputSchema
        });
    }

    return mcpTools;
}

module.exports = { getTools, getInteractionTools, getMcpTools, isMcpToolCallAllowed };

