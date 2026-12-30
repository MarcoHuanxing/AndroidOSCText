package com.aost.bridge

import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import com.aost.bridge.databinding.ItemHistoryBinding
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class HistoryAdapter(
    private val onFill: (BridgeClient.HistoryItem) -> Unit,
    private val onResend: (BridgeClient.HistoryItem) -> Unit,
) : RecyclerView.Adapter<HistoryAdapter.VH>() {

    private var items: List<BridgeClient.HistoryItem> = emptyList()
    private val timeFmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())

    fun submitList(newItems: List<BridgeClient.HistoryItem>) {
        items = newItems.reversed()
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
        val binding = ItemHistoryBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return VH(binding)
    }

    override fun onBindViewHolder(holder: VH, position: Int) {
        val item = items[position]
        holder.binding.histText.text = item.fullText.ifBlank { item.text }
        val meta = buildString {
            append(if (item.at > 0) timeFmt.format(Date(item.at)) else "--:--:--")
            if (item.chunks > 1) append(" · ${item.chunks}段")
            if (item.sticky) append(" · 常驻")
            if (item.streamed) append(" · 流式")
        }
        holder.binding.histMeta.text = meta
        holder.binding.histBody.setOnClickListener { onFill(item) }
        holder.binding.histResend.setOnClickListener { onResend(item) }
    }

    override fun getItemCount(): Int = items.size

    class VH(val binding: ItemHistoryBinding) : RecyclerView.ViewHolder(binding.root)
}
