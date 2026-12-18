import clsx from 'clsx';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { clamp, MARKER_HOVER_WIDTH, MARKER_MAX_HEIGHT, MARKER_PITCH, markerContentHeight, markerLadderWidth, markerY, nearestMarker, type ITimelineMarker, type MarkerTone } from './markers.ts';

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
/** 动画时间常数（ms）：悬停刻度变宽/变亮。 */
const WIDTH_TAU = 100;
const OPACITY_TAU = 120;
/** 刻度默认淡色，鼠标碰到的那一个变亮。 */
const DEFAULT_OPACITY = 0.45;
const HOVER_OPACITY = 1;

/**
 * 时间线右侧的定位刻度条：只有有颜色边的顶层行（收到的消息、发出的消息、用户输入、定时、外部事件）有刻度。
 * 刻度等距排布（间距 12px），默认宽 14px、淡色，鼠标碰到的那一个变宽变亮；刻度少时轨道只有一小段，
 * 超过 520px 时轨道锁在 520px、里面滚动（不自动跟随，用户自己滚）；上下还有刻度时对应边缘渐隐，
 * 靠边三档刻度变窄成梯子；悬停时有 tooltip，点刻度平滑滚过去。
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
	/** 指针相对刻度条可见顶部的纵坐标；undefined 表示没在悬停（宽限期内仍保留）。 */
	const hoverY = useRef<number | undefined>(undefined);
	const leaveTimer = useRef(0);
	const trackRectRef = useRef<DOMRect | undefined>(undefined);
	/** 上一次的 markers，用来发现索引变化（悬停的刻度换位置）和「在前面加载了更早的刻度」。 */
	const previousMarkers = useRef(markers);
	/** 各刻度当前的动画值，按 marker.key 存：加载新旧刻度、窗口替换时旧刻度沿用原值平滑过渡。 */
	const lastStyle = useRef(new Map<string, { width: number; opacity: number; element?: HTMLSpanElement }>());
	/** 当前生效的渐隐 mask：上下还有刻度时顶部/底部渐隐，没变就不重写 style。 */
	const maskRef = useRef('');
	const animRef = useRef<{ last: number }>({ last: 0 });
	const frame = useRef(0);
	const pendingMeasure = useRef(false);
	const jumpTimer = useRef(0);

	/** 量轨道高度和轨道矩形：刻度少时是内容高度，超过 520px（或可用高度）就锁住。行位置只在点击和悬停里现算。 */
	const measure = useCallback(() => {
		const scroller = scrollerRef.current;
		const track = trackRef.current;
		const root = rootRef.current;
		const wrap = wrapRef.current;
		if (!scroller || !track || !root || !wrap) return;
		const rows = markersRef.current;
		const scrollHeight = scroller.scrollHeight;
		const clientHeight = scroller.clientHeight;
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
		trackRectRef.current = track.getBoundingClientRect();
		const hoveredIndex = hoveredRef.current;
		if (hoveredIndex !== undefined) {
			const visibleY = clamp(markerY(hoveredIndex) - track.scrollTop, 16, Math.max(16, targetHeight - 16));
			setHovered(current => current && current.index === hoveredIndex && Math.abs(current.y - visibleY) < 0.5 ? current : { index: hoveredIndex, y: visibleY });
		}
	}, [scrollerRef]);

	/** 一帧：鼠标碰到的那一个刻度变宽变亮平滑过渡，更新渐隐和梯子；还有没收住的返回 true。 */
	const paint = useCallback((dt: number): boolean => {
		const track = trackRef.current;
		if (!track || !shownRef.current) return false;
		const trackHeight = trackHeightRef.current;
		const count = markersRef.current.length;
		const hoveredIndex = hoveredRef.current;
		const contentHeight = markerContentHeight(count);
		const maxStripScroll = Math.max(0, contentHeight - trackHeight);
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

		let animating = false;
		const styles = lastStyle.current;
		const markerList = markersRef.current;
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
			const marker = markerList[index]!;
			let style = styles.get(marker.key);
			if (!style) {
				style = { width: widthTarget, opacity: opacityTarget, element: tick };
				styles.set(marker.key, style);
				tick.style.width = `${widthTarget}px`;
				tick.style.opacity = `${opacityTarget}`;
				continue;
			}
			if (style.element !== tick) {
				// 同一个 key 换了 DOM 节点：把记下的当前值写上去，再继续平滑逼近目标。
				style.element = tick;
				tick.style.width = `${style.width.toFixed(1)}px`;
				tick.style.opacity = `${style.opacity.toFixed(3)}`;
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
	}, []);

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
		const previous = previousMarkers.current;
		previousMarkers.current = markers;
		// 只清掉已经不存在的刻度；还在的沿用之前的动画值。
		const alive = new Set(markers.map(marker => marker.key));
		for (const key of lastStyle.current.keys()) if (!alive.has(key)) lastStyle.current.delete(key);
		// 悬停的刻度还在就继续悬停（索引跟着换）。
		if (hoveredRef.current !== undefined) {
			const hoveredKey = previous[hoveredRef.current]?.key;
			const nextIndex = hoveredKey === undefined ? -1 : markers.findIndex(marker => marker.key === hoveredKey);
			if (nextIndex >= 0) {
				hoveredRef.current = nextIndex;
				setHovered(current => current && current.index === nextIndex ? current : current && { ...current, index: nextIndex });
			} else {
				hoveredRef.current = undefined;
				setHovered(undefined);
				hoverY.current = undefined;
			}
		}
		// 往前加载了更早的刻度：旧刻度在刻度列里整体下移 offset 个槽，把滚动量补上，它们屏幕位置不动。
		const track = trackRef.current;
		if (track && shownRef.current && previous.length > 0 && markers.length > previous.length) {
			const offset = markers.findIndex(marker => marker.key === previous[0]!.key);
			if (offset > 0 && previous.every((marker, index) => markers[offset + index]?.key === marker.key)) track.scrollTop += offset * MARKER_PITCH;
		}
		animRef.current = { last: 0 };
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
		};
		scroller.addEventListener('scroll', onScroll, { passive: true });
		const onTrackScroll = () => {
			if (hoverY.current !== undefined) applyHover(hoverY.current);
			schedule(false);
		};
		track.addEventListener('scroll', onTrackScroll, { passive: true });
		const onTrackWheel = (event: WheelEvent) => {
			// 刻度列装不下时滚轮滚刻度列自己；没溢出时转给时间线。
			// 点刻度平滑滚动途中两者都不动 jump.active、不接力给时间线，免得把平滑滚动打断。
			const overflow = track.scrollHeight > track.clientHeight + 1;
			if (overflow) return;
			if (event.ctrlKey) return;
			event.preventDefault();
			if (jumpRef.current.active) return;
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
					<div className="pointer-events-none absolute right-full z-20 mr-2 max-w-72 -translate-y-1/2 rounded-md border border-line bg-raised px-2 py-1 text-xs shadow-md" style={{ top: hovered.y }}>
						<div className="truncate text-fg">{markers[hovered.index]!.label}</div>
						{markers[hovered.index]!.summary && <div className="mt-0.5 truncate text-fg-3">{markers[hovered.index]!.summary}</div>}
					</div>
				)}
			</div>
		</div>
	);
});
