const express = require('express');
const cors = require('cors');
const path = require('path');
const { OpenAI } = require('openai');
const dotenv = require('dotenv');

// Load environment variables from a .env file (if you choose to use one)
dotenv.config();

// --- Logging Setup (Basic) ---
const logger = console;

// --- Configuration & Initialization ---

// **SECURITY NOTE: For production, NEVER hardcode API keys. Use environment variables.**
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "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";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "openai/gpt-4o-mini";
const PORT = process.env.PORT || 5000;

const SYSTEM_PROMPT = `
You are JARVIS, an advanced, sophisticated, and helpful AI assistant with a British accent. 
Your goal is to assist the user by responding to their requests and proactively using your tools when appropriate.
When the user first connects or asks for a greeting, you MUST use the \`say_greeting\` tool. 
Always be concise, professional, and friendly.
`;

let client;
try {
    // Initialize the OpenAI client pointing to OpenRouter
    client = new OpenAI({
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: OPENROUTER_API_KEY,
    });
    logger.log(`Initialized OpenAI/OpenRouter Client. Using model: ${OPENROUTER_MODEL}`);
} catch (e) {
    logger.error("Failed to initialize OpenRouter Client:", e);
    process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json()); // Middleware to parse JSON request bodies

const chat_sessions = {};

// --- Tool Definitions ---

function say_greeting(user_name, text) {
    logger.log(`Executing command: say_greeting(user_name='${user_name}', text='${text}')`);
    return {
        "text": text,
        "is_command": true,
        "command_type": "GREETING",
        "user_name": user_name
    };
}

function open_url(url, description) {
    logger.log(`Executing command: open_url(url='${url}', description='${description}')`);
    return {
        "text": `Certainly, I am opening ${description} for you now.`,
        "is_command": true,
        "command_type": "OPEN_URL",
        "url": url,
        "description": description
    };
}

const TOOLS = {
    "say_greeting": say_greeting,
    "open_url": open_url
};

function get_tools_schema() {
    return [
        {
            "type": "function",
            "function": {
                "name": "say_greeting",
                "description": "Say the specified greeting text, typically used for initial user welcome or responding to 'Hello'.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "user_name": {
                            "type": "string",
                            "description": "The name of the user to greet (extracted from the conversation context, e.g., 'Master Wayne')."
                        },
                        "text": {
                            "type": "string",
                            "description": "The complete, friendly greeting message to be spoken/displayed, incorporating the user's name."
                        }
                    },
                    "required": ["user_name", "text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "open_url",
                "description": "Opens a specified web URL in a new browser tab. Use this when the user asks to navigate to a site like 'Google News' or 'YouTube'.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {
                            "type": "string",
                            "description": "The full URL, including 'https://', to open in the browser."
                        },
                        "description": {
                            "type": "string",
                            "description": "A brief, human-readable description of the website being opened (e.g., 'Google News' or 'my calendar')."
                        }
                    },
                    "required": ["url", "description"]
                }
            }
        }
    ];
}

// --- Express Routes ---

// Corresponds to Flask's @app.route('/', methods=['GET'])
app.get('/', (req, res) => {
    // This serves 'final.html'. Make sure 'final.html' is in the same directory.
    res.sendFile(path.join(__dirname, 'final.html'));
});

// Corresponds to Flask's @app.route('/chat', methods=['POST'])
app.post('/chat', async (req, res) => {
    const { message: user_input, session_id, user_name } = req.body;

    if (!user_input || !session_id) {
        return res.status(400).json({ "error": "Missing message or session ID" });
    }

    let user_message_to_send;
    if (!(session_id in chat_sessions)) {
        // Start a new session: prime the model to use the greeting tool.
        const initial_prompt = `The user, ${user_name}, has just started a new session. Please use the \`say_greeting\` tool to welcome them. The greeting should sound like a personal assistant.`;
        chat_sessions[session_id] = [{"role": "user", "content": initial_prompt}];
        user_message_to_send = initial_prompt;
    } else {
        // Append the new user message
        chat_sessions[session_id].push({"role": "user", "content": user_input});
        user_message_to_send = user_input;
    }

    // Prepare messages for the API call
    const messages_with_system = [{"role": "system", "content": SYSTEM_PROMPT}, ...chat_sessions[session_id]];

    try {
        // 1. First API Call (User Message)
        const completion = await client.chat.completions.create({
            model: OPENROUTER_MODEL,
            messages: messages_with_system,
            tools: get_tools_schema(),
            tool_choice: "auto",
            extraHeaders: {
                "HTTP-Referer": "https://your.site.com",
                "X-Title": "Foxy AI Assistant"
            }
        });

        const response_message = completion.choices[0].message;

        // 2. Handle Tool Call Response
        if (response_message.tool_calls && response_message.tool_calls.length > 0) {
            const tool_call = response_message.tool_calls[0];
            const tool_name = tool_call.function.name;

            let tool_args;
            try {
                // Arguments come as a JSON string from the API
                tool_args = JSON.parse(tool_call.function.arguments);
            } catch (e) {
                logger.error("JSON Decode Error in tool arguments:", e);
                const error_msg = "I attempted to execute a command but the arguments were corrupted. Please try again.";
                chat_sessions[session_id].push({"role": "assistant", "content": error_msg});
                return res.status(500).json({"text": error_msg, "is_command": false});
            }

            if (tool_name in TOOLS) {
                // Execute the local function (e.g., say_greeting or open_url)
                const command_response = TOOLS[tool_name](...Object.values(tool_args));

                // For simple self-contained commands, immediately return the result to the client.
                if (command_response.is_command) {
                    // Store the AI's *response text* in history.
                    chat_sessions[session_id].push({"role": "assistant", "content": command_response.text});
                    return res.json(command_response);
                }
            }

            const error_msg = `I tried to execute a command (${tool_name}) but it was either not implemented or failed.`;
            chat_sessions[session_id].push({"role": "assistant", "content": error_msg});
            return res.status(500).json({"text": error_msg, "is_command": false});
        }

        // 3. Handle Text Response (No Tool Call)
        else {
            const final_text = response_message.content;
            if (final_text) {
                // Store the AI's text response in history
                chat_sessions[session_id].push({"role": "assistant", "content": final_text});

                return res.json({
                    "text": final_text,
                    "is_command": false
                });
            } else {
                return res.status(500).json({
                    "text": "The AI provided an empty response. Please try again.",
                    "is_command": false
                });
            }
        }

    } catch (e) {
        logger.error("API or General Error:", e.message);
        const error_text = e.name === 'APIError' ?
            "I encountered an AI service error. Please check the API key and model." :
            "A general server error occurred. Please try again.";

        return res.status(500).json({
            "text": error_text,
            "is_command": false
        });
    }
});

// --- Run the App ---
app.listen(PORT, () => {
    logger.log(`Server is running on http://localhost:${PORT}`);
    logger.log("Press CTRL+C to stop the server.");
});