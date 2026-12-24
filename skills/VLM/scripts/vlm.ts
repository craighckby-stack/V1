import ZAI, { VisionMessage } from 'z-ai-web-dev-sdk';

function createVisionMessages(prompt: string, imageUrl: string): VisionMessage[] {
    return [
        {
            role: 'assistant',
            content: [
                { type: 'text', text: 'Output only text, no markdown.' }
            ]
        },
        {
            role: 'user',
            content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: imageUrl } }
            ]
        }
    ];
}

async function main(imageUrl: string, prompt: string) {
    if (!imageUrl || !prompt) {
        console.error('imageUrl and prompt are required parameters');
        return;
    }

    try {
        const zai = await ZAI.create();
        const messages = createVisionMessages(prompt, imageUrl);
        const model = 'glm-4.6v';

        const response = await zai.chat.completions.createVision({
            model,
            messages,
            thinking: { type: 'disabled' }
        });

        const reply = response.choices?.[0]?.message?.content;
        console.log('Vision model reply:');
        console.log(reply ?? JSON.stringify(response, null, 2));
    } catch (err: any) {
        console.error('Vision chat failed:', err?.message || err);
    }
}

main("https://cdn.bigmodel.cn/static/logo/register.png", "Please describe this image.");