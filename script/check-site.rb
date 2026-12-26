# frozen_string_literal: true

require "addressable/uri"
require "jekyll"
require "nokogiri"
require "set"
require "tmpdir"

RESERVED_POST_OUTPUT = %r{\Ablog/(?:(?:tags|page[0-9]+)/)?index\.html\z}

def output_path(site, item)
  item.destination(site.dest).delete_prefix("#{site.dest}/")
end

def duplicate_errors(items, label)
  items.group_by { |item| yield(item) }.filter_map do |key, matches|
    next if matches.size < 2

    "#{label} #{key.inspect}: #{matches.map(&:relative_path).join(', ')}"
  end
end

def post_route_errors(site)
  posts = site.posts.docs
  reserved = posts.filter_map do |post|
    path = output_path(site, post)
    next unless RESERVED_POST_OUTPUT.match?(path)

    "Reserved blog route #{post.url.inspect}: #{post.relative_path}"
  end

  reserved + duplicate_errors(posts, "Duplicate post slug") { |post| post.data["slug"] } +
    duplicate_errors(posts, "Duplicate post output") { |post| output_path(site, post) }
end

def site_link_error(source, value, baseurl, files, anchors)
  url = source.join(value)
  return unless %w[http https].include?(url.scheme) && url.host&.casecmp?(source.host)

  path = Addressable::URI.unencode(url.path)
  return unless baseurl.empty? || path == baseurl || path.start_with?("#{baseurl}/")

  path = path.delete_prefix(baseurl).delete_prefix("/")
  destination = [path, File.join(path, "index.html").delete_prefix("/")].find { |entry| files.include?(entry) }
  return "missing file" unless destination

  fragment = Addressable::URI.unencode(url.fragment).to_s.split(":~:", 2).first
  return if fragment.to_s.empty? || !anchors.key?(destination)
  return if anchors[destination].include?(fragment) || fragment.casecmp?("top")

  "missing anchor #{fragment.inspect}"
rescue Addressable::URI::InvalidURIError
  "invalid URL"
end

def link_errors(site)
  files = Dir.glob("**/*", base: site.dest).select { |path| File.file?(File.join(site.dest, path)) }.to_set
  documents = files.grep(/\.html\z/).to_h do |path|
    [path, Nokogiri::HTML5(File.binread(File.join(site.dest, path)), nil, "UTF-8")]
  end
  anchors = documents.transform_values do |html|
    (html.css("[id]").map { |node| node["id"] } + html.css("a[name]").map { |node| node["name"] }).to_set
  end
  origin = Addressable::URI.parse(site.config.fetch("url"))
  baseurl = site.baseurl.to_s.delete_suffix("/")

  documents.flat_map do |path, html|
    public_path = path.sub(%r{(^|/)index\.html\z}, '\1')
    source = origin.join("#{baseurl}/#{Addressable::URI.encode_component(public_path, Addressable::URI::CharacterClasses::PATH)}")
    html.css("[href], [src]").flat_map do |node|
      %w[href src].filter_map do |attribute|
        value = node[attribute]&.strip
        next if value.to_s.empty?

        problem = site_link_error(source, value, baseurl, files, anchors)
        "#{path}: #{attribute}=#{value.inspect} (#{problem})" if problem
      end
    end
  end.uniq
end

def fail_on(errors)
  return if errors.empty?

  abort errors.join("\n")
end

source = File.expand_path("..", __dir__)
Jekyll::PluginManager.require_from_bundler

Dir.mktmpdir("check-jekyll-") do |destination|
  config = Jekyll.configuration(
    "config" => File.join(source, "_config.yml"),
    "source" => source,
    "destination" => destination,
    "incremental" => false,
    "strict_front_matter" => true
  )
  site = Jekyll::Site.new(config)

  # Check scheduled and unpublished posts, then build with the normal visibility rules.
  site.future = true
  site.unpublished = true
  site.read
  fail_on(post_route_errors(site))
  site.future, site.unpublished = site.config.values_at("future", "unpublished")

  Jekyll::Hooks.register :site, :pre_render do |building_site|
    outputs = []
    building_site.each_site_file { |item| outputs << item }
    fail_on(duplicate_errors(outputs, "Duplicate site output") { |item| output_path(building_site, item) })
  end

  site.process
  fail_on(link_errors(site))
  puts "Jekyll build, routes, and internal links passed (#{site.posts.docs.size} posts)."
end
