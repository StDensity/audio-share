package dev.remoteaudio.control.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.ui.theme.AppColors

private val LocalSkeletonAlpha = compositionLocalOf { 0.62f }

/**
 * One shared pulse per skeleton group. Reduced-motion users get a static
 * placeholder instead of an infinite shimmer.
 */
@Composable
private fun SkeletonGroup(
    label: String,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val reducedMotion = rememberReducedMotion()
    val alpha = if (reducedMotion) {
        0.62f
    } else {
        val transition = rememberInfiniteTransition(label = "skeleton")
        val pulse by transition.animateFloat(
            initialValue = 0.40f,
            targetValue = 0.78f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 900, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "skeleton-pulse",
        )
        pulse
    }
    CompositionLocalProvider(LocalSkeletonAlpha provides alpha) {
        Box(
            modifier = modifier.clearAndSetSemantics {
                contentDescription = label
            },
        ) {
            content()
        }
    }
}

@Composable
private fun SkeletonBlock(
    modifier: Modifier,
    shape: Shape = RoundedCornerShape(8.dp),
) {
    val alpha = LocalSkeletonAlpha.current
    Box(
        modifier = modifier
            .clip(shape)
            .background(AppColors.SurfaceHigh.copy(alpha = alpha)),
    )
}

@Composable
private fun SkeletonTrackRow(showAction: Boolean) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 6.dp),
    ) {
        SkeletonBlock(Modifier.size(46.dp), RoundedCornerShape(10.dp))
        Spacer(Modifier.width(10.dp))
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            SkeletonBlock(Modifier.fillMaxWidth(0.58f).height(14.dp))
            SkeletonBlock(Modifier.fillMaxWidth(0.38f).height(11.dp))
        }
        if (showAction) {
            Spacer(Modifier.width(10.dp))
            SkeletonBlock(Modifier.size(20.dp), RoundedCornerShape(6.dp))
        }
    }
}

@Composable
internal fun SkeletonTrackList(
    modifier: Modifier = Modifier,
    count: Int = 6,
    showAction: Boolean = true,
    label: String = "Loading content",
) {
    SkeletonGroup(label = label, modifier = modifier) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            repeat(count) { SkeletonTrackRow(showAction = showAction) }
        }
    }
}

@Composable
internal fun SkeletonHomeContent(
    modifier: Modifier = Modifier,
    label: String = "Loading your music",
) {
    SkeletonGroup(label = label, modifier = modifier) {
        Column(modifier = Modifier.fillMaxWidth()) {
            SkeletonBlock(
                modifier = Modifier
                    .padding(top = 14.dp, bottom = 10.dp)
                    .width(132.dp)
                    .height(16.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                repeat(3) {
                    Column(modifier = Modifier.width(108.dp)) {
                        SkeletonBlock(Modifier.size(108.dp), RoundedCornerShape(14.dp))
                        Spacer(Modifier.height(8.dp))
                        SkeletonBlock(Modifier.fillMaxWidth(0.82f).height(13.dp))
                        Spacer(Modifier.height(5.dp))
                        SkeletonBlock(Modifier.fillMaxWidth(0.56f).height(11.dp))
                    }
                }
            }
            SkeletonBlock(
                modifier = Modifier
                    .padding(top = 20.dp, bottom = 8.dp)
                    .width(148.dp)
                    .height(16.dp),
            )
            repeat(4) { SkeletonTrackRow(showAction = true) }
        }
    }
}

@Composable
internal fun SkeletonDetailHero(
    modifier: Modifier = Modifier,
    label: String = "Loading details",
) {
    SkeletonGroup(label = label, modifier = modifier) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 8.dp, bottom = 12.dp),
        ) {
            SkeletonBlock(Modifier.size(104.dp), RoundedCornerShape(12.dp))
            Spacer(Modifier.width(16.dp))
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SkeletonBlock(Modifier.fillMaxWidth(0.72f).height(22.dp))
                SkeletonBlock(Modifier.fillMaxWidth(0.45f).height(14.dp))
                SkeletonBlock(Modifier.fillMaxWidth(0.32f).height(12.dp))
            }
        }
    }
}
