import clsx from 'clsx';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { clamp, MARKER_HOVER_WIDTH, MARKER_MAX_HEIGHT, MARKER_PITCH, MARKER_WIDTH, markerContentHeight, markerLadderWidth, markerY, nearestMarker, type ITimelineMarker, type MarkerTone } from './markers.ts';

/** 点击刻度后的跳转状态：平滑滚动期间 active 为 true，这期间时间线不加载更早/更新、不重新打开「跟着底部」。token 用来作废被用户滚动打断的跳转。 */
export interface IJumpState {
	active: boolean;
	token: number;
}

const TONE_CLASS: Record<MarkerTone, string> = {
	in: 'bg-source-in',
	out: 'bg-source-out',
	accent: 'bg-accent',
	muted: 'bg-line-strong',
};

/** 刻度条顶部/底部还有刻度时的渐隐范围：按轨道高度取 10%，16–28px（别把梯子盖得太淡）。 */
function fadeHeight(trackHeight: number): number {
	return Math.round(clamp(trackHeight * 0.1, 16, 28));
}
/** 鼠标离刻度条多远仍算在刻度条上：左右各 16px、上下各 8px，上下移动时左右漂一点不会掉。 */
const HOVER_TOLERANCE_X = 16;
const HOVER_TOLERANCE_Y = 8;
/** 鼠标离开刻度条后多久才取消悬停和 tooltip（期间回来就继续）。 */
const LEAVE_GRACE_MS = 160;
/** 鼠标在刻度条上时找最近刻度的命中半径（px）。 */
const HIT_RADIUS = 12;
/** 点击跳转时行顶上方留的距离（px）。 */
const JUMP_GAP = 8;
/** 可用高度不到这个就不显示（px）。 */
const MIN_HEIGHT = 120;
/** 滚动停这么久（ms）算跳转落地。 */
const JUMP_SETTLE_MS = 160;
/** 动画时间常数（ms）：悬停刻度变宽/变亮、刻度列自动跟随。 */
const WIDTH_TAU = 100;
const OPACITY_TAU = 120;
const STRIP_SCROLL_TAU = 120;
/** 刻度默认淡色，鼠标碰到的那一个变亮。 */
const DEFAULT_OPACITY = 0.45;
const HOVER_OPACITY = 1;

interface IRowBox {
	/** 这一行相对滚动内容顶部的位置和底。 */
	readonly top: number;
	readonly bottom: number;
}

/**
 * 时间线右侧的定位刻度条：只有有颜色边的顶层行（收到的消息、发出的消息、你对成员说、定时、外部事件）有刻度。
 * 刻度等距排布（间距 12px），默认宽 14px、淡色，鼠标碰到的那一个变宽变亮；刻度少时轨道只有一小段，
 * 超过 520px 时轨道锁在 520px、里面滚动；上下还有刻度时对应边缘渐隐，靠边三档刻度变窄成梯子；
 * 当前视野对应的刻度会自动滚到中间；悬停时有 tooltip，点刻度平滑滚过去。
 * 滚动和悬停只直接改刻度 style，不逐帧重渲染；手机不显示。
 */
export const TimelineMarkers = memo(function TimelineMarkers({ markers, scrollerRef, contentRef, jumpRef, bottomInset, onJump, onLanded }: {
	markers: readonly ITimelineMarker[];
	scrollerRef: RefObject<HTMLDivElement | null>;
	contentRef: RefObject<HTMLDivElement | null>;
	jumpRef: { current: IJumpState };
	/** 底部让出的高度：审批条和「回到底部」按钮。 */
	bottomInset: number;
	/** 点击刻度，先停止跟着底部。 */
	onJump: () => void;
	/** 跳转落地，落地在顶部时时间线自己决定要不要接着加载更早的。 */
	onLanded: () => void;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	const trackRef = useRef<HTMLDivElement>(null);
	const tickRefs = useRef<(HTMLSpanElement | null)[]>([]);
	const markersRef = useRef(markers);
	markersRef.current = markers;
	const onJumpRef = useRef(onJump);
	onJumpRef.current = onJump;
	const onLandedRef = useRef(onLanded);
	onLandedRef.current = onLanded;

	const [shown, setShown] = useState(false);
	const shownRef = useRef(false);
	const [trackHeight, setTrackHeight] = useState(() => Math.min(markerContentHeight(markers.length), MARKER_MAX_HEIGHT));
	const trackHeightRef = useRef(trackHeight);
	const [hovered, setHovered] = useState<{ readonly index: number; readonly y: number } | undefined>();
	const hoveredRef = useRef<number | undefined>(undefined);
	/** 用户自己滚过刻度列（滚轮）：时间线滚动之前不要自动跟随把它拉回去。 */
	const manualTrack = useRef(false);
	/** 指针相对刻度条可见顶部的纵坐标；undefined 表示没在悬停（宽限期内仍保留）。 */
	const hoverY = useRef<number | undefined>(undefined);
	const leaveTimer = useRef(0);
	/** 上次量到的各行位置：刻度列自动跟随时用它算当前视野里有哪些刻度。 */
	const metricsRef = useRef<IRowBox[]>([]);
	/** 上次量到的各刻度行的相对 top/height、当时的 markers 和宽度：只在它们变了或位置真的动了时重读 rect。 */
	const lastMeasure = useRef<{ markers: readonly ITimelineMarker[]; width: number; boxes: readonly ({ top: number; height: number } | undefined)[] } | undefined>(undefined);
	/** 行 key 到行元素的缓存，markers 变了或元素从文档里掉了就重建。 */
	const elementCache = useRef<{ markers: readonly ITimelineMarker[]; elements: Map<string, HTMLElement> } | undefined>(undefined);
	const trackRectRef = useRef<DOMRect | undefined>(undefined);
	/** 各刻度当前的动画值。 */
	const lastStyle = useRef<{ width: number; opacity: number }[]>([]);
	/** 当前生效的渐隐 mask：上下还有刻度时顶部/底部渐隐，没变就不重写 style。 */
	const maskRef = useRef('');
	const animRef = useRef<{ last: number }>({ last: 0 });
	const frame = useRef(0);
	const pendingMeasure = useRef(false);
	const jumpTimer = useRef(0);

	/** 量轨道高度、行位置和轨道矩形；流式输出只在末尾长高时不逐行重读 rect。读都在写之前。 */
	const measure = useCallback(() => {
		const scroller = scrollerRef.current;
		const content = contentRef.current;
		const track = trackRef.current;
		const root = rootRef.current;
		const wrap = wrapRef.current;
		if (!scroller || !content || !track || !root || !wrap) return;
		const rows = markersRef.current;
		const scrollHeight = scroller.scrollHeight;
		const clientHeight = scroller.clientHeight;
		const scrollTop = scroller.scrollTop;
		const scrollerRect = scroller.getBoundingClientRect();
		const available = root.clientHeight;
		const scrollbar = scroller.offsetWidth - scroller.clientWidth;
		const targetHeight = Math.min(markerContentHeight(rows.length), MARKER_MAX_HEIGHT, available);
		const shouldShow = rows.length > 0 && scrollHeight - clientHeight >= 8 && available >= MIN_HEIGHT && targetHeight > 0;
		if (shownRef.current !== shouldShow) {
			shownRef.current = shouldShow;
			setShown(shouldShow);
		}
		if (!shouldShow) {
			if (hoveredRef.current !== undefined) {
				hoveredRef.current = undefined;
				setHovered(undefined);
			}
			hoverY.current = undefined;
			return;
		}
		trackHeightRef.current = targetHeight;
		track.style.height = `${targetHeight}px`;
		setTrackHeight(current => current === targetHeight ? current : targetHeight);
		wrap.style.marginRight = `${scrollbar + 2}px`;

		const cachedElements = elementCache.current;
		let elements: Map<string, HTMLElement>;
		if (cachedElements && cachedElements.markers === rows && cachedElements.elements.size === rows.length && [...cachedElements.elements.values()].every(element => element.isConnected)) {
			elements = cachedElements.elements;
		} else {
			const needed = new Set(rows.map(marker => marker.key));
			elements = new Map();
			for (const element of content.querySelectorAll<HTMLElement>('[data-scroll-id]')) {
				const id = element.getAttribute('data-scroll-id');
				if (id !== null && needed.has(id)) elements.set(id, element);
			}
			elementCache.current = { markers: rows, elements };
		}
		const readBox = (marker: ITimelineMarker) => {
			const element = elements.get(marker.key);
			if (!element) return undefined;
			const rect = element.getBoundingClientRect();
			return { top: rect.top - scrollerRect.top + scrollTop, height: rect.height };
		};
		const width = scroller.clientWidth;
		const previous = lastMeasure.current;
		let boxes: readonly ({ top: number; height: number } | undefined)[];
		if (previous && previous.markers === rows && previous.width === width) {
			// 流式输出只在末尾长高时，所有刻度行都不会动：只拿最后一个刻度行比一下，位置/高度变了才全量重读。
			boxes = previous.boxes;
			const lastIndex = rows.length - 1;
			const fresh = readBox(rows[lastIndex]!);
			const cached = boxes[lastIndex];
			const moved = !fresh || !cached || Math.abs(fresh.top - cached.top) > 0.5 || Math.abs(fresh.height - cached.height) > 0.5;
			if (moved) {
				boxes = rows.map(readBox);
				lastMeasure.current = { markers: rows, width, boxes };
			}
		} else {
			boxes = rows.map(readBox);
			lastMeasure.current = { markers: rows, width, boxes };
		}
		metricsRef.current = boxes.map(box => box ? { top: box.top, bottom: box.top + box.height } : { top: -1, bottom: -1 });
		trackRectRef.current = track.getBoundingClientRect();
		const hoveredIndex = hoveredRef.current;
		if (hoveredIndex !== undefined) {
			const visibleY = clamp(markerY(hoveredIndex) - track.scrollTop, 16, Math.max(16, targetHeight - 16));
			setHovered(current => current && current.index === hoveredIndex && Math.abs(current.y - visibleY) < 0.5 ? current : { index: hoveredIndex, y: visibleY });
		}
	}, [contentRef, scrollerRef]);

	/** 一帧：刻度列自动跟随视野（没在悬停且装不下时）、鼠标碰到的那一个刻度变宽变亮平滑过渡；还有没收住的返回 true。 */
	const paint = useCallback((dt: number): boolean => {
		const scroller = scrollerRef.current;
		const track = trackRef.current;
		if (!scroller || !track || !shownRef.current) return false;
		const trackHeight = trackHeightRef.current;
		const count = markersRef.current.length;
		const boxes = metricsRef.current;
		const scrollTop = scroller.scrollTop;
		const clientHeight = scroller.clientHeight;
		const hoveredIndex = hoveredRef.current;
		const hovering = hoverY.current !== undefined;
		const contentHeight = markerContentHeight(count);
		const maxStripScroll = Math.max(0, contentHeight - trackHeight);
		let animating = false;

		// 没在悬停、没手动滚过刻度列，且刻度列装不下：把当前视野对应的刻度挪到刻度条中间。
		if (!hovering && !manualTrack.current && maxStripScroll > 0) {
			let sum = 0;
			let count0 = 0;
			for (let index = 0; index < count; index++) {
				const box = boxes[index];
				if (box && box.top >= 0 && box.bottom > scrollTop && box.top < scrollTop + clientHeight) {
					sum += markerY(index);
					count0 += 1;
				}
			}
			if (count0 > 0) {
				const desired = clamp(sum / count0 - trackHeight / 2, 0, maxStripScroll);
				const delta = desired - track.scrollTop;
				if (Math.abs(delta) < 0.6) {
					if (delta !== 0) track.scrollTop = desired;
				} else {
					const next = track.scrollTop + delta * (1 - Math.exp(-dt / STRIP_SCROLL_TAU));
					if (Math.abs(next - track.scrollTop) < 0.5) track.scrollTop = desired;
					else {
						track.scrollTop = next;
						animating = true;
					}
				}
			}
		}
		const stripScroll = track.scrollTop;
		// 上下还有刻度时渐隐：上还有上面渐隐，下还有下面渐隐，都没有就清掉。
		const above = maxStripScroll > 0 && stripScroll > 0.5;
		const below = maxStripScroll > 0 && stripScroll < maxStripScroll - 0.5;
		const fade = fadeHeight(trackHeight);
		const middle = Math.round(fade * 0.55);
		const mask = above && below
			? `linear-gradient(to bottom, rgba(0,0,0,0) 0, rgba(0,0,0,0.6) ${middle}px, #000 ${fade}px, #000 calc(100% - ${fade}px), rgba(0,0,0,0.6) calc(100% - ${middle}px), rgba(0,0,0,0) 100%)`
			: above
				? `linear-gradient(to bottom, rgba(0,0,0,0) 0, rgba(0,0,0,0.6) ${middle}px, #000 ${fade}px, #000 100%)`
				: below
					? `linear-gradient(to bottom, #000 0, #000 calc(100% - ${fade}px), rgba(0,0,0,0.6) calc(100% - ${middle}px), rgba(0,0,0,0) 100%)`
					: '';
		if (mask !== maskRef.current) {
			maskRef.current = mask;
			track.style.maskImage = mask;
			track.style.setProperty('-webkit-mask-image', mask);
		}

		const styles = lastStyle.current;
		const kw = 1 - Math.exp(-dt / WIDTH_TAU);
		const ko = 1 - Math.exp(-dt / OPACITY_TAU);
		for (let index = 0; index < count; index++) {
			const tick = tickRefs.current[index];
			if (!tick) continue;
			const y = markerY(index) - stripScroll;
			if (y < -MARKER_PITCH * 2 || y > trackHeight + MARKER_PITCH * 2) continue;
			const active = index === hoveredIndex;
			const widthTarget = active ? MARKER_HOVER_WIDTH : markerLadderWidth(y, trackHeight, above, below);
			const opacityTarget = active ? HOVER_OPACITY : DEFAULT_OPACITY;
			let style = styles[index];
			if (!style) {
				style = { width: widthTarget, opacity: opacityTarget };
				styles[index] = style;
				tick.style.width = `${widthTarget}px`;
				tick.style.opacity = `${opacityTarget}`;
				continue;
			}
			let width = style.width + (widthTarget - style.width) * kw;
			let opacity = style.opacity + (opacityTarget - style.opacity) * ko;
			if (Math.abs(widthTarget - width) < 0.05) width = widthTarget;
			else animating = true;
			if (Math.abs(opacityTarget - opacity) < 0.005) opacity = opacityTarget;
			else animating = true;
			if (Math.abs(width - style.width) > 0.01) {
				tick.style.width = `${width.toFixed(1)}px`;
				style.width = width;
			}
			if (Math.abs(opacity - style.opacity) > 0.002) {
				tick.style.opacity = `${opacity.toFixed(3)}`;
				style.opacity = opacity;
			}
		}
		return animating;
	}, [scrollerRef]);

	const step = useCallback((time: number) => {
		frame.current = 0;
		const anim = animRef.current;
		const dt = anim.last > 0 ? clamp(time - anim.last, 1, 50) : 16;
		anim.last = time;
		if (pendingMeasure.current) {
			pendingMeasure.current = false;
			measure();
		}
		if (paint(dt)) frame.current = requestAnimationFrame(step);
		else anim.last = 0;
	}, [measure, paint]);

	const schedule = useCallback((measureNeeded: boolean) => {
		if (measureNeeded) pendingMeasure.current = true;
		if (!frame.current) frame.current = requestAnimationFrame(step);
	}, [step]);

	const armJumpEnd = useCallback(() => {
		window.clearTimeout(jumpTimer.current);
		const token = jumpRef.current.token;
		jumpTimer.current = window.setTimeout(() => {
			if (!jumpRef.current.active || jumpRef.current.token !== token) return;
			jumpRef.current.active = false;
			onLandedRef.current();
		}, JUMP_SETTLE_MS);
	}, [jumpRef]);

	/** 悬停到指针纵坐标 y（相对刻度条顶部）：找可见刻度里最近的，更新 tooltip。 */
	const applyHover = useCallback((y: number) => {
		hoverY.current = y;
		const track = trackRef.current;
		if (!track) return;
		const index = nearestMarker(markersRef.current.length, track.scrollTop, trackHeightRef.current, y, HIT_RADIUS);
		if (index === undefined) {
			if (hoveredRef.current !== undefined) {
				hoveredRef.current = undefined;
				setHovered(undefined);
			}
		} else {
			hoveredRef.current = index;
			const trackHeightNow = trackHeightRef.current;
			const visibleY = clamp(markerY(index) - track.scrollTop, 16, Math.max(16, trackHeightNow - 16));
			setHovered(current => current && current.index === index && Math.abs(current.y - visibleY) < 0.5 ? current : { index, y: visibleY });
		}
		schedule(false);
	}, [schedule]);

	const cancelLeave = useCallback(() => {
		window.clearTimeout(leaveTimer.current);
		leaveTimer.current = 0;
	}, []);

	const clearHover = useCallback(() => {
		hoverY.current = undefined;
		if (hoveredRef.current !== undefined) {
			hoveredRef.current = undefined;
			setHovered(undefined);
		}
		schedule(false);
	}, [schedule]);

	const armLeave = useCallback(() => {
		if (leaveTimer.current) return;
		leaveTimer.current = window.setTimeout(() => {
			leaveTimer.current = 0;
			clearHover();
		}, LEAVE_GRACE_MS);
	}, [clearHover]);

	useLayoutEffect(() => {
		tickRefs.current.length = markers.length;
		lastStyle.current = [];
		animRef.current = { last: 0 };
		hoverY.current = undefined;
		if (hoveredRef.current !== undefined) {
			hoveredRef.current = undefined;
			setHovered(undefined);
		}
		measure();
		if (paint(16)) schedule(false);
	}, [markers, measure, paint, schedule]);

	useEffect(() => {
		const scroller = scrollerRef.current;
		const content = contentRef.current;
		const track = trackRef.current;
		const root = rootRef.current;
		const wrapper = root?.parentElement ?? null;
		if (!scroller || !content || !track || !root || !wrapper) return;
		const observer = new ResizeObserver(() => schedule(true));
		observer.observe(content);
		observer.observe(scroller);
		observer.observe(root);
		const onScroll = () => {
			if (jumpRef.current.active) armJumpEnd();
			// 时间线动了：之前手动滚刻度列的状态作废，刻度列重新跟随视野。
			manualTrack.current = false;
			schedule(false);
		};
		scroller.addEventListener('scroll', onScroll, { passive: true });
		const onTrackScroll = () => {
			if (hoverY.current !== undefined) applyHover(hoverY.current);
			schedule(false);
		};
		track.addEventListener('scroll', onTrackScroll, { passive: true });
		const onTrackWheel = (event: WheelEvent) => {
			// 刻度列装不下时滚轮滚刻度列自己；没溢出时转给时间线。
			const overflow = track.scrollHeight > track.clientHeight + 1;
			if (overflow) {
				manualTrack.current = true;
				jumpRef.current.active = false;
				return;
			}
			if (event.ctrlKey) return;
			event.preventDefault();
			jumpRef.current.active = false;
			const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
			scroller.scrollBy(0, event.deltaY * unit);
		};
		track.addEventListener('wheel', onTrackWheel, { passive: false });
		// 悬停判定放大到刻度条左右各 16px、上下各 8px；离开后留 160ms 宽限。
		const onPointerMove = (event: PointerEvent) => {
			if (!shownRef.current) return;
			const rect = trackRectRef.current;
			if (!rect) return;
			const inside = event.clientX >= rect.left - HOVER_TOLERANCE_X && event.clientX <= rect.right + HOVER_TOLERANCE_X
				&& event.clientY >= rect.top - HOVER_TOLERANCE_Y && event.clientY <= rect.bottom + HOVER_TOLERANCE_Y;
			if (!inside) {
				if (hoverY.current !== undefined || hoveredRef.current !== undefined) armLeave();
				return;
			}
			cancelLeave();
			applyHover(clamp(event.clientY - rect.top, 0, Math.max(0, rect.height)));
		};
		const onPointerLeave = () => {
			if (hoverY.current !== undefined || hoveredRef.current !== undefined) armLeave();
		};
		wrapper.addEventListener('pointermove', onPointerMove);
		wrapper.addEventListener('pointerleave', onPointerLeave);
		schedule(true);
		return () => {
			observer.disconnect();
			scroller.removeEventListener('scroll', onScroll);
			track.removeEventListener('scroll', onTrackScroll);
			track.removeEventListener('wheel', onTrackWheel);
			wrapper.removeEventListener('pointermove', onPointerMove);
			wrapper.removeEventListener('pointerleave', onPointerLeave);
			cancelAnimationFrame(frame.current);
			frame.current = 0;
			window.clearTimeout(jumpTimer.current);
			cancelLeave();
		};
	}, [scrollerRef, contentRef, jumpRef, schedule, armJumpEnd, applyHover, cancelLeave, armLeave]);

	const onClick = (event: MouseEvent<HTMLDivElement>) => {
		if (!shownRef.current) return;
		const scroller = scrollerRef.current;
		const content = contentRef.current;
		const track = trackRef.current;
		if (!scroller || !content || !track) return;
		const rect = track.getBoundingClientRect();
		const y = clamp(event.clientY - rect.top, 0, rect.height);
		const index = nearestMarker(markersRef.current.length, track.scrollTop, trackHeightRef.current, y, HIT_RADIUS);
		const marker = index === undefined ? undefined : markersRef.current[index];
		if (!marker) return;
		let element: HTMLElement | undefined;
		for (const candidate of content.querySelectorAll<HTMLElement>('[data-scroll-id]')) {
			if (candidate.getAttribute('data-scroll-id') === marker.key) {
				element = candidate;
				break;
			}
		}
		if (!element) return;
		// 点击时现算目标位置：中途展开收起会让上次量的位置过期。
		const rowTop = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
		const top = clamp(rowTop - JUMP_GAP, 0, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
		jumpRef.current.token += 1;
		jumpRef.current.active = true;
		onJumpRef.current();
		armJumpEnd();
		scroller.scrollTo({ top, behavior: 'smooth' });
	};

	return (
		<div ref={rootRef} aria-hidden className="pointer-events-none absolute right-0 z-20 flex items-center max-md:hidden" style={{ top: 12, bottom: bottomInset }}>
			<div ref={wrapRef} className="relative">
				<div
					ref={trackRef}
					className={clsx('relative w-7 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden', shown ? 'visible pointer-events-auto' : 'invisible pointer-events-none')}
					style={{ height: trackHeight }}
					onClick={onClick}
				>
					<div className="relative w-full" style={{ height: markerContentHeight(markers.length) }}>
						{markers.map((marker, index) => (
							<span
								key={marker.key}
								ref={element => { tickRefs.current[index] = element; }}
								className={clsx('absolute right-0 -translate-y-1/2 rounded-full', TONE_CLASS[marker.tone])}
								style={{ top: markerY(index), height: 3, opacity: 0 }}
							/>
						))}
					</div>
				</div>
				{hovered && markers[hovered.index] && (
					<div
						className="pointer-events-none absolute right-full z-20 mr-2 max-w-64 -translate-y-1/2 truncate whitespace-nowrap rounded-md border border-line bg-raised px-2 py-1 text-xs text-fg shadow-md"
						style={{ top: hovered.y }}
					>
						{markers[hovered.index]!.label}
					</div>
				)}
			</div>
		</div>
	);
});
