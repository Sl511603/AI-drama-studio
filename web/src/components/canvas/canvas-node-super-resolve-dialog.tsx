import { useEffect, useMemo, useState } from "react";
import { Input, Radio } from "antd";
import { Sparkles } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { defaultImageParamsForModel } from "@/lib/model-selection";
import type { AiConfig } from "@/stores/use-config-store";
import { useImageToolSource } from "./use-image-tool-source";

/**
 * AI 超分参数：走图片模型的编辑链路重绘细节，因此需要提示词、模型与目标尺寸。
 * 没有独立超分接口时，用「原图作参考 + 放大提示词 + 更高分辨率档位」实现同等效果。
 */
export type CanvasImageSuperResolvePayload = {
    prompt: string;
    generationConfig: Partial<Pick<AiConfig, "model" | "imageModel" | "size" | "imageResolution" | "quality">>;
};

type SuperResolveDialogProps = {
    dataUrl: string;
    open: boolean;
    config: AiConfig;
    onClose: () => void;
    onConfirm: (payload: CanvasImageSuperResolvePayload) => void;
};

// 常见画幅，用于把任意原图尺寸归一到模型能接受的 size 取值。
const COMMON_RATIOS: Array<{ label: string; value: number }> = [
    { label: "1:1", value: 1 },
    { label: "4:3", value: 4 / 3 },
    { label: "3:4", value: 3 / 4 },
    { label: "3:2", value: 3 / 2 },
    { label: "2:3", value: 2 / 3 },
    { label: "16:9", value: 16 / 9 },
    { label: "9:16", value: 9 / 16 },
    { label: "21:9", value: 21 / 9 },
];

const MULTIPLIERS = [2, 4];
const MAX_LONG_EDGE = 4096;

const DEFAULT_PROMPT =
    "对这张图片做超分辨率重建：完整保留原图构图、人物身份、姿态、服装、文字与所有细节，不新增、不删除、不改变任何元素；只提升清晰度、纹理与边缘质量，去除压缩噪点和模糊。";

function closestRatio(width: number, height: number) {
    const ratio = width / height;
    let best = COMMON_RATIOS[0];
    let distance = Number.POSITIVE_INFINITY;
    for (const item of COMMON_RATIOS) {
        const current = Math.abs(Math.log(ratio) - Math.log(item.value));
        if (current < distance) {
            distance = current;
            best = item;
        }
    }
    return best.label;
}

export function CanvasNodeSuperResolveDialog(props: SuperResolveDialogProps) {
    return props.open && props.dataUrl ? <SuperResolveEditor key={props.dataUrl} {...props} /> : null;
}

function SuperResolveEditor({ dataUrl, config, onClose, onConfirm }: SuperResolveDialogProps) {
    const { size, error } = useImageToolSource(dataUrl);
    const [multiplier, setMultiplier] = useState(2);
    const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
    const [generationConfig, setGenerationConfig] = useState<AiConfig>(config);

    useEffect(() => {
        setPrompt(DEFAULT_PROMPT);
        setMultiplier(2);
        setGenerationConfig(config);
    }, [config, dataUrl]);

    const model = generationConfig.imageModel || generationConfig.model;
    const capability = useMemo(() => modelCapabilityConfigFor(generationConfig, model), [generationConfig, model]);

    // 目标长边同时受原图倍数与模型上限约束，避免提交一个后端必然拒绝的尺寸。
    const targetLongEdge = size ? Math.min(Math.round(Math.max(size.width, size.height) * multiplier), MAX_LONG_EDGE) : 0;
    const outputSize = size && targetLongEdge
        ? {
              width: Math.round((size.width / Math.max(size.width, size.height)) * targetLongEdge),
              height: Math.round((size.height / Math.max(size.width, size.height)) * targetLongEdge),
          }
        : null;
    const resolutionValues = capability.image?.resolution.supported ? capability.image.resolution.values : [];
    const sizeValues = capability.image?.size.values || [];
    const ready = Boolean(size && outputSize && prompt.trim());

    const submit = () => {
        if (!ready || !outputSize) return;
        const ratio = closestRatio(outputSize.width, outputSize.height);
        onConfirm({
            prompt: prompt.trim(),
            generationConfig: {
                model,
                imageModel: model,
                // 只在模型声明支持该取值时传 size / 分辨率档，避免提交后端必然拒绝的参数。
                ...(sizeValues.includes(ratio) ? { size: ratio } : {}),
                ...(resolutionValues.length ? { imageResolution: pickResolution(resolutionValues, targetLongEdge) } : {}),
            },
        });
    };

    return (
        <AppModal
            open
            centered
            title="AI 超分"
            width={880}
            onCancel={onClose}
            okText="生成高清图"
            okButtonProps={{ disabled: !ready }}
            onOk={submit}
        >
            <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_320px]">
                <figure className="m-0 flex flex-col items-center justify-center gap-3 rounded-lg border border-border bg-surface-active p-3">
                    <img alt="待超分的图片" src={dataUrl} draggable={false} className="max-h-[52vh] max-w-full object-contain" />
                    <figcaption className="text-sm text-muted-foreground">
                        {size ? `原图 ${size.width} × ${size.height} px` : error || "正在读取图片…"}
                    </figcaption>
                </figure>

                <div className="flex flex-col gap-4">
                    <div>
                        <h3 className="text-base font-semibold">放大倍率</h3>
                        <p className="mt-1 text-sm text-muted-foreground">AI 重建细节并另存为新图片，原图保留。</p>
                    </div>
                    <Radio.Group
                        value={multiplier}
                        onChange={(event) => setMultiplier(Number(event.target.value))}
                        className="flex flex-col gap-2"
                    >
                        {MULTIPLIERS.map((value) => (
                            <Radio key={value} value={value} disabled={Boolean(size && Math.max(size.width, size.height) * value <= Math.max(size.width, size.height))}>
                                {value}× 放大
                                {size ? `（长边 ${Math.min(Math.round(Math.max(size.width, size.height) * value), MAX_LONG_EDGE)} px）` : ""}
                            </Radio>
                        ))}
                    </Radio.Group>

                    <div className="space-y-2">
                        <div className="text-sm font-medium text-muted-foreground">处理模型</div>
                        <ModelPicker
                            config={generationConfig}
                            value={model}
                            capability="image"
                            fullWidth
                            showSelectedPrice={false}
                            onChange={(next) =>
                                setGenerationConfig((current) => ({
                                    ...current,
                                    model: next,
                                    imageModel: next,
                                    ...defaultImageParamsForModel(current, next),
                                }))
                            }
                        />
                    </div>

                    <div className="space-y-2">
                        <div className="text-sm font-medium text-muted-foreground">补充要求</div>
                        <Input.TextArea
                            rows={5}
                            value={prompt}
                            onChange={(event) => setPrompt(event.target.value)}
                            placeholder="默认保留构图与全部细节，只提升清晰度。可补充纹理、材质或降噪要求。"
                        />
                    </div>

                    <output className="rounded-lg border border-border bg-surface-active px-3 py-2 text-sm">
                        {outputSize ? `输出约 ${outputSize.width} × ${outputSize.height} px` : "等待读取原图尺寸"}
                    </output>
                    {size && !resolutionValues.length ? (
                        <p className="text-xs text-muted-foreground">当前模型未声明分辨率档位，实际输出尺寸由模型决定；需要精确放大时请换支持 2K/4K 的模型。</p>
                    ) : null}
                    {error ? (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    ) : null}
                    <p className="flex items-start gap-2 text-sm text-muted-foreground">
                        <Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden />
                        由所选图片模型重绘放大，可能微调极细纹理；对文字、证件类图片请放大后复核。
                    </p>
                </div>
            </div>
        </AppModal>
    );
}

/** 按目标长边挑选最接近的分辨率档位；模型声明的是 1k/2k/4k 这类档位名。 */
function pickResolution(values: string[], targetLongEdge: number) {
    const numeric = values
        .map((value) => ({ value, pixels: resolutionPixels(value) }))
        .filter((item): item is { value: string; pixels: number } => item.pixels > 0)
        .sort((left, right) => left.pixels - right.pixels);
    if (!numeric.length) return values[0];
    const fit = numeric.find((item) => item.pixels >= targetLongEdge);
    return (fit || numeric[numeric.length - 1]).value;
}

function resolutionPixels(value: string) {
    const match = /^(\d+(?:\.\d+)?)\s*k$/i.exec(value.trim());
    return match ? Math.round(Number(match[1]) * 1024) : 0;
}
